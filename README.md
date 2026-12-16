# NASA Astronomy Picture of the Day — Chronological Observatory & Latency Lab

A React + Vite application that explores every NASA Astronomy Picture of the Day (APOD) published on any calendar date since **June 16, 1995**—paired with an interactive **Latency Lab** designed for curious students to watch and feel how data moves across modern web architectures.

## Architecture

* **Edge-First Static Shards:** Serves pre-normalized, Brotli-compressed day-of-year shards (`v1/shards/{MM}-{DD}.json`, ~15 KB) and single-date records (`v1/dates/{YYYY-MM-DD}.json`, ~800 B) from Cloudflare R2 behind a global CDN (`apod-data.thomasmeyer.space`), updated automatically every day by a scheduled Cloudflare Cron Worker.
* **Tiered Local Storage & Hedged Reads:** Caches visited dates—and supports opt-in streaming sync of all 366 shards (`v1/archive-shards.ndjson`, ~4.7 MB Brotli)—in browser IndexedDB with a bounded L1 RAM mirror, hedged Edge reads, and automatic fallback to NASA's `science.nasa.gov` API if Edge is unreachable.
* **Interactive 1-vs-1 Latency Lab (`LATENCY LAB` button):** Lazy-loaded native `<dialog>` that races **Local Storage (`0 HTTP`)**, **Cloudflare Edge CDN (`1 HTTP`)**, and **NASA Origin (`science.nasa.gov · 1 HTTP`)** side by side for any single date, using W3C Resource Timing network durations and explicit byte provenance (`wire` vs `decoded`).
* **Direct Media & Strict CSP:** High-resolution images and videos stream directly from NASA's servers (never re-hosted in R2 or IndexedDB), and Cloudflare Pages serves the app with a strict zero-`'unsafe-inline'` `Content-Security-Policy` via `public/_headers`.

## Q&A

### Why aren't there any images in the Latency Lab?

**First and foremost, ethics and copyright.** While some of these Astronomy Picture of the Day images are U.S. government public domain, taken by NASA telescopes, others are copyrighted works by independent astrophotographers who licensed NASA (not third-party apps) to host their photos and videos. My Cloudflare R2 edge storage mirrors lightweight, structured metadata: dates, titles, descriptions, etc. By design, it never re-hosts copies of anyone's photography or video.

With that in mind, we can't run an honest experiment if *every* single one of the three data sources we've carefully set up is reliant on the NASA servers hosting these images and videos. The only way to provide a true, accurate sense of how data flows from **Local Storage**, **Cloudflare Edge servers**, and **NASA servers** to this app is to focus on the lightweight, structured metadata we can actually fetch from each of these sources.

### If Local Storage is so much faster, why not sync the entire archive immediately on page load?

First-load speed and user bandwidth matter more than preloading 31 years of calendar dates most visitors will never click. Streaming all 11,500+ records costs `~4.7 MB` over the wire (`~20 MB` uncompressed in IndexedDB). Forcing that download on arrival would stall mobile or metered connections and compete for bandwidth with today's NASA photograph.

This NASA APOD Observatory uses **lazy, demand-driven caching**. It's designed to automatically fetch the calendar date you're viewing (`~15 KB` from the Edge CDN) and cache it locally. Every repeat visit is instant (`0 HTTP`), while syncing all 31 years is an explicit opt-in via **SYNC 31-YR LOCAL (~5 MB)** in the Latency Lab.

### Why do Edge CDN and NASA Origin server responses get much faster when I re-run the same date, and why is NASA Origin occasionally faster than Edge CDN?

In short, **pull-through edge caching**. When you click **RANDOM**, the nearest Cloudflare edge server probably doesn't have that file in its local cache yet (`MISS`), so it pulls the pre-built static JSON from my R2 storage bucket. NASA's own edge cache (WordPress VIP) will also likely miss and has to run WordPress/PHP plus a database query to fetch the relevant data.

If you immediately click **RUN LIVE RACE** on the same date, both caches should be warm: the Edge CDN drops to a local POP `HIT` (`~40–60 ms`), and NASA's short-lived cache layers produce a meaningfully faster response. While both caches are hot, you're racing two nearby global CDNs head-to-head, so whichever edge server sits closer to your ISP can win by a few milliseconds. Click **RANDOM** (or wait a couple of minutes for NASA's caches to cool) to see the cold-miss gap return.

### Why is there an airport code (e.g., DFW) under Edge CDN, and what does POP · HIT mean?

Every Cloudflare response includes a **3-letter IATA airport code** associated with the physical data center that answered your browser (e.g., `DFW`, `ORD`, `LHR`, or `NRT`). Naming data centers after nearby airports is a decades-old Internet tradition shared by Cloudflare, AWS, Google, and even NASA's own web servers because airport codes are globally unique and immediately tell engineers where on Earth a packet traveled.

**POP** stands for **Point of Presence**—one of the 300+ Cloudflare-managed neighborhood edge data centers around the world. Using a routing technique called **Anycast**, one web address automatically steers your device to the closest healthy POP instead of sending your request across the country. **HIT** means that nearby POP already had a cached copy ready in memory; **MISS** means it was the first recent request at that POP, so it fetched the static file from my R2 storage bucket and saved a copy locally for the next 24 hours.

## Local Development

1. Clone the repository.
2. Install dependencies with `npm install`.
3. Run the local development server with `npm run dev`.
4. Build for production with `npm run build` (or inspect locally with `npm run preview`).
