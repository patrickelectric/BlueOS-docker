// Puts the fine-tuned static model (see finetune/train.py) next to the index instead of
// pruning the plain potion model, so the build needs neither the download nor a GPU.
import { copyFileSync, mkdirSync } from 'fs'
import { join } from 'path'

const source = join(import.meta.dir, 'finetune')
const output = join(import.meta.dir, '../../public/assets/location-search')
mkdirSync(output, { recursive: true })
for (const file of ['static-model.json', 'static-model.bin']) copyFileSync(join(source, file), join(output, file))
console.log('Static model: fine-tuned potion')
