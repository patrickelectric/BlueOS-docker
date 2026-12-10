export interface Entry {
  en: string
  pt: string
  place_en: string
  place_pt: string
  // Route to open, with routed tabs already filled in, or app:<tag> for components in App.vue
  path: string
  // Tabs that are not part of the route, [en, pt] titles to click after navigation
  click_tabs: [string, string][]
  // CSS selector of the nearest data-testid or id
  anchor?: string
  file: string
}
