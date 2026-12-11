# Contrastive fine-tune of the static model on (question, answer entry) pairs.
# Hyperparameters are picked on an inner split of the training questions only, then the model is
# refit on every training question. The int8 output has the same format and size as the input.
# Usage: python train.py export.json <base model path without extension> <A|B|all> <out path without extension>
# To refit the shipped model, from core/frontend:
#   bun scripts/location-search/build-static-model.ts
#   bun scripts/location-search/finetune/export.ts /tmp/export.json
#   python scripts/location-search/finetune/train.py /tmp/export.json public/assets/location-search/static-model all /tmp/finetuned
# and copy /tmp/finetuned.{bin,json,config.json} to scripts/location-search/finetune/static-model.*
import functools
import json
import random
import sys
import time

import numpy as np
import torch
import torch.nn.functional as F


def load_json(path):
    with open(path, encoding="utf-8") as file:
        return json.load(file)


data_path, base, train_fold, out = sys.argv[1:5]
dev = "cuda" if torch.cuda.is_available() else "cpu"
data = load_json(data_path)
meta = load_json(base + ".json")
V, D = len(meta["pieces"]), meta["dim"]
raw = np.fromfile(base + ".bin", dtype=np.uint8)
scales = np.frombuffer(raw[: V * 4].tobytes(), dtype="<f4")
quant = np.frombuffer(raw[V * 4 :].tobytes(), dtype=np.int8).reshape(V, D)
E0 = torch.tensor(quant.astype(np.float32) * scales[:, None], device=dev)

entries = data["entries"]
questions = [q for q in data["questions"] if train_fold in ("all", q["fold"])]
places = sorted({e["place"] for e in entries})
place_entries = {p: [i for i, e in enumerate(entries) if e["place"] == p] for p in places}
entry_place = torch.tensor([places.index(e["place"]) for e in entries], device=dev)


def bag_inputs(lists):
    flat = torch.tensor([t for ids in lists for t in ids] or [0], device=dev)
    offsets = torch.tensor([0] + [len(ids) for ids in lists][:-1], device=dev).cumsum(0)
    return flat, offsets


text_in, place_in = bag_inputs([e["text"] for e in entries]), bag_inputs([e["place_text"] for e in entries])


def bag(emb, inputs):
    return F.normalize(F.embedding_bag(inputs[0], emb, inputs[1], mode="mean"), dim=-1)


def docs_of(emb):
    # same mix as LocationSearch.embedEntries: the string plus half of the place it lives in
    return F.normalize(bag(emb, text_in) + 0.5 * bag(emb, place_in), dim=-1)


def queries_of(emb, qs):
    return bag(emb, bag_inputs([q["ids"] for q in qs]))


def primary(q):
    return places.index(q["expected"][0])


@torch.no_grad()
def score(emb, qs):
    # semantic only, best entry per place, like the app: returns (top1 hits, top3 hits)
    sims = queries_of(emb, qs) @ docs_of(emb).T
    by_place = torch.full((len(qs), len(places)), -9.0, device=dev)
    by_place = by_place.scatter_reduce(1, entry_place.expand(len(qs), -1), sims, "amax", include_self=True)
    order = by_place.topk(3, dim=1).indices.cpu().tolist()
    top1 = top3 = 0
    for q, top in zip(qs, order):
        ok = [places.index(p) for p in q["expected"] if p in places]
        top1 += top[0] in ok
        top3 += any(p in ok for p in top)
    return top1, top3


def batch_loss(emb, batch, cfg, rng):
    q = queries_of(emb, batch)
    want = torch.tensor([primary(b) for b in batch], device=dev)
    if cfg["neg"] == "index":
        logits = q @ docs_of(emb).T / cfg["tau"]
        pos = want[:, None] == entry_place[None, :]
        return (torch.logsumexp(logits, 1) - torch.logsumexp(logits.masked_fill(~pos, -1e9), 1)).mean()
    # in-batch negatives: one answer entry per question, the other questions' entries are the negatives
    picked = torch.tensor([rng.choice(place_entries[places[w]]) for w in want.tolist()], device=dev)
    logits = q @ docs_of(emb)[picked].T / cfg["tau"]
    same = (want[:, None] == want[None, :]) & ~torch.eye(len(batch), dtype=torch.bool, device=dev)
    return F.cross_entropy(logits.masked_fill(same, -1e9), torch.arange(len(batch), device=dev))


def train(qs, cfg, checkpoints, seed, evaluate=None):
    """Returns {steps: emb} snapshots, or {steps: score} when evaluate is given."""
    torch.manual_seed(seed)
    rng = random.Random(seed)
    emb = torch.nn.Parameter(E0.clone())
    opt = torch.optim.Adam([emb], lr=cfg["lr"])
    snaps = {}
    if 0 in checkpoints:
        snaps[0] = evaluate(E0) if evaluate else E0.clone()
    for step in range(1, max(checkpoints) + 1):
        batch = rng.sample(qs, min(cfg["batch"], len(qs)))
        loss = batch_loss(emb, batch, cfg, rng) + cfg["l2"] * ((emb - E0) ** 2).sum()
        opt.zero_grad()
        loss.backward()
        opt.step()
        if step in checkpoints:
            snaps[step] = evaluate(emb.detach()) if evaluate else emb.detach().clone()
    return snaps


def inner_splits(qs, seed):
    groups = {}
    for q in qs:
        groups.setdefault(q["group"], []).append(q)
    keys = sorted(groups)
    random.Random(seed).shuffle(keys)
    keys.sort(key=lambda k: -len(groups[k]))
    halves = ([], [])
    for k in keys:
        halves[0 if len(halves[0]) <= len(halves[1]) else 1].extend(groups[k])
    return [(halves[0], halves[1]), (halves[1], halves[0])]


GRID = [
    {"lr": lr, "tau": tau, "l2": l2, "neg": neg, "batch": 16}
    for lr in (3e-4, 1e-3, 3e-3, 1e-2)
    for tau in (0.05, 0.1)
    for l2 in (0.0, 1e-4, 1e-3)
    for neg in ("batch", "index")
]


def inner_results():
    """Returns {(grid index, steps): [(top1, top3, questions)] per inner split}."""
    results = {}
    for cfg_id, cfg in enumerate(GRID):
        for a, b in inner_splits(questions, 0):
            snaps = train(a, cfg, [0, 25, 50, 100, 200, 400], 0, evaluate=functools.partial(score, qs=b))
            for step, (top1, top3) in snaps.items():
                results.setdefault((cfg_id, step), []).append((top1, top3, len(b)))
    return results


def pick_config():
    start = time.time()
    results = inner_results()

    def mean_score(key):
        rows = results[key]
        return sum(top1 + top3 for top1, top3, _ in rows) / sum(n for *_, n in rows)

    baseline = mean_score((0, 0))
    ranked = sorted(results, key=lambda key: (-mean_score(key), key[1], key[0]))
    print(
        f"inner split on {len(questions)} questions ({train_fold}), baseline (no training) top1+top3 per question {baseline:.3f}"
    )
    for key in ranked[:5]:
        print("  ", GRID[key[0]], "steps", key[1], round(mean_score(key), 3))
    best = ranked[0]
    chosen = {
        "config": GRID[best[0]],
        "steps": best[1],
        "inner_score": mean_score(best),
        "baseline_inner_score": baseline,
    }
    print("chosen", chosen, f"({time.time() - start:.0f}s)")
    return chosen


def save(emb, chosen):
    changed = np.abs(emb - E0.cpu().numpy()).max(1) > 0
    new_scale = np.maximum(np.abs(emb).max(1) / 127, 1e-12).astype("<f4")
    new_quant = np.round(emb / new_scale[:, None]).clip(-127, 127).astype(np.int8)
    scales_out = np.where(changed, new_scale, scales).astype("<f4")
    quant_out = np.where(changed[:, None], new_quant, quant)
    with open(out + ".json", "w", encoding="utf-8") as file:
        json.dump(meta, file, ensure_ascii=False, separators=(",", ":"))
    with open(out + ".bin", "wb") as file:
        file.write(scales_out.tobytes() + quant_out.tobytes())
    chosen["tokens_changed"] = int(changed.sum())
    with open(out + ".config.json", "w", encoding="utf-8") as file:
        json.dump(chosen, file, indent=1)
    print("saved", out, "tokens changed", int(changed.sum()), "of", V)


def main():
    chosen = pick_config()
    steps = chosen["steps"]
    emb = E0.clone() if steps == 0 else train(questions, chosen["config"], [steps], 0)[steps]
    save(emb.cpu().numpy(), chosen)


main()
