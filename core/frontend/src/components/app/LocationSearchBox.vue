<template>
  <v-autocomplete
    v-model="selected"
    :items="results"
    :search-input.sync="query"
    :loading="loading"
    item-text="entry.en"
    return-object
    no-filter
    hide-no-data
    hide-details
    dense
    solo-inverted
    flat
    prepend-inner-icon="mdi-magnify"
    class="mx-2"
    style="max-width: 320px"
    @focus="load"
    @change="open"
  >
    <template #item="{ item }">
      <v-list-item-content>
        <v-list-item-title>{{ portuguese ? item.entry.pt : item.entry.en }}</v-list-item-title>
        <v-list-item-subtitle>{{ portuguese ? item.entry.place_pt : item.entry.place_en }}</v-list-item-subtitle>
      </v-list-item-content>
    </template>
  </v-autocomplete>
</template>

<script lang="ts">
import Vue from 'vue'

import openLocation from '@/libs/location-search/open'
import { LocationSearch, Result } from '@/libs/location-search/search'
import { StaticEmbedder } from '@/libs/location-search/static-embedding'
import settings from '@/store/settings'

const assets = `${import.meta.env.BASE_URL}assets/location-search`
let search: Promise<LocationSearch> | undefined

async function loadSearch(): Promise<LocationSearch> {
  const [entries, embedder] = await Promise.all([
    fetch(`${assets}/index.json`).then((response) => response.json()),
    StaticEmbedder.load(assets),
  ])
  const location_search = new LocationSearch(entries, embedder)
  await location_search.embedEntries()
  return location_search
}

export default Vue.extend({
  name: 'LocationSearchBox',
  data() {
    return {
      query: '' as string | null,
      results: [] as Result[],
      selected: null as Result | null,
      loading: false,
    }
  },
  computed: {
    portuguese(): boolean {
      return settings.language === 'pt_BR'
    },
  },
  watch: {
    async query(value: string | null) {
      if (!value || !search) {
        this.results = []
        return
      }
      this.results = await (await search).search(value, 8)
    },
  },
  methods: {
    async load() {
      if (search) return
      this.loading = true
      search = loadSearch()
      await search.finally(() => { this.loading = false })
    },
    async open(result: Result | null) {
      if (!result) return
      this.selected = null
      await openLocation(result.entry, this.$router, this.portuguese)
    },
  },
})
</script>
