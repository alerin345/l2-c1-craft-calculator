# L2 C1 Craft Calculator

Static craft calculator for Lineage 2 Chronicle 1 (Harbingers of War).

- Catalog is the home page: sidebar filters (category, grade, heavy/light/robe, sub-type), sorting by profit, and a panel that asks for the most impactful missing prices.
- Global search in the header (press `/`), each item has its own page (`#r=<recipe id>`) with a craft-or-buy verdict and inline inputs for missing prices.
- Search any craftable item and see its full material tree.
- Catalog of all craftable weapons, armor, jewelry, arrows, shots and materials with filters by type, sub-type and grade, plus per-unit craft cost.
- Two cost columns: **Skup** (buying materials through buy orders at *MAX Buy*) and **Kupno** (buying directly from the market at *MIN Sell*).
- NPC shop column: the item's standard (default) price, plus a per-item "available in shop" toggle so the calculator can buy it from the NPC when cheaper.
- Intermediate materials are crafted or bought automatically (whichever is cheaper) or forced per item.
- Shopping list, editable prices (saved in the browser), "used in" links.

## Data

- `public/data/recipes.json` — recipes, ingredients and item info scraped from [lineage2wiki.org/c1](https://lineage2wiki.org/c1/recipe/).
- `public/data/prices.json` — market prices from the "Server: Legacy" table (updated 30.11), transcribed with OCR.

The scraper lives in `scraper/` and is intentionally git-ignored. Run it locally with `python scraper/scrape.py --icons` to regenerate the data.

## Run locally

```
npx serve public
```

## Deploy

Pushing to `main` deploys to Vercel (static site, output directory `public`).
