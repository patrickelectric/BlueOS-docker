import VueRouter from 'vue-router'

import { Entry } from './types'

function sleep(milliseconds: number): Promise<void> {
  return new Promise((resolve) => { setTimeout(resolve, milliseconds) })
}

// Pages load their data after navigation, so keep looking for a while
async function waitFor<T>(find: () => T | undefined, timeout = 10000): Promise<T | undefined> {
  for (let elapsed = 0; elapsed < timeout; elapsed += 250) {
    const found = find()
    if (found) return found
    await sleep(250)
  }
  return undefined
}

function findByText(text: string): HTMLElement | undefined {
  const needle = text.split('…')[0].trim()
  const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT)
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    if (node.textContent?.includes(needle) && node.parentElement?.offsetParent) return node.parentElement
  }
  return undefined
}

// Opens the page or app bar menu of an entry, clicks the tabs that are not in the route and flashes the element
export default async function openLocation(entry: Entry, router: VueRouter, portuguese: boolean): Promise<void> {
  if (entry.path.startsWith('app:')) {
    document.querySelector<HTMLElement>(`#${entry.path.slice(4)}-button`)?.click()
  } else if (router.currentRoute.path !== entry.path) {
    await router.push(entry.path)
  }
  for (const titles of entry.click_tabs) {
    const title = titles[portuguese ? 1 : 0]
    const tab = await waitFor(() => [...document.querySelectorAll<HTMLElement>('.v-tab')]
      .find((element) => element.textContent?.trim().startsWith(title)))
    tab?.click()
  }
  const target = await waitFor(() => (entry.anchor ? document.querySelector<HTMLElement>(entry.anchor) : null)
    ?? findByText(portuguese ? entry.pt : entry.en))
  if (!target) return
  target.scrollIntoView({ block: 'center', behavior: 'smooth' })
  target.animate([{ outline: '3px solid orange' }, { outline: '3px solid transparent' }], { duration: 2500 })
}
