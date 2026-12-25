---
'react-class-variants': minor
---

Slotted recipes resolve faster. Variants and compound variants are matched once
per recipe call instead of once per slot, and with `merge` set the merged class
names are now cached, as they already were for root recipes.

- The `cache` option now covers slotted recipes too: one entry per combination
  of variant values, 100 per recipe by default (root recipes keep 500).
  `cache: { maxSize }` sets the bound for both, and `cache: false` turns both
  off. `merge` must now be a pure function for slotted recipes too: it no longer
  runs on every slot call.
- A slot that gets a class from `slotClassNames` or the slot call's `className`
  still runs `merge` on every call.
- `styled()` components copy props with fewer lookups per prop.
- Compiled recipes with variants retain 10–20% less memory.
