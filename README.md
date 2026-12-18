# JioSaavn Plugin for Nuclear

Provides high-quality JioSaavn streams with fast resolution, plus optional
Metadata, Lyrics, Playlist import, Dashboard, and Discovery.

## Features

- **Strict candidate matching** — search results are filtered so only the
  correct track plays. Wrong variants (e.g. remix, piano, cover, live) are
  filtered out unless the track you're playing actually is that variant.
- **YouTube fallback** — if a track isn't available on JioSaavn, or JioSaavn
  fails, playback falls back to a YouTube stream via yt-dlp. The real YouTube
  candidates then appear in the track's candidate list, so you can switch
  between videos.
- **Quality ladder** — streams at 320 kbps when available, falling back to
  160 kbps and then 96 kbps. The displayed quality always reflects the file
  actually received.
- **Metadata** — search tracks, albums, artists, and playlists, with album
  and artist pages.
- **Playlist import** — import a JioSaavn playlist from its link via
  Playlists > Import from URL.
- **Discovery** — recommendations are filtered the same way: artists already
  in your queue and unwanted variants (remix, cover, lo-fi, …) are excluded,
  and duplicates are removed, so what surfaces is the closest match. It
  works well for English tracks too — though, as below, JioSaavn's catalog
  is Hindi-first, so results will vary.

## Other Features

- **Search on YouTube** — while a track is playing on JioSaavn and you want
  to hear it on YouTube instead, simply right-click the track in the queue
  panel and select **Search on YouTube** from the candidate list. Playback
  switches to YouTube, the real video candidates appear in the list so you
  can pick a different one, and your choice is remembered for next time that
  track falls back to YouTube.

## Settings (Settings > JioSaavn)

- **Preferred streaming quality** — 320 / 160 / 96 kbps (default 320). The
  ladder only goes downward from your preference.
- **Dashboard & discovery** — **off by default.** Although JioSaavn carries a
  large English catalog and many prominent songs in other languages, its
  charts, playlists, artists, and albums mainly focus on Hindi and Indian
  tracks. Enable it if that's your listening.
- **Lyrics** — **off by default.** JioSaavn's lyrics catalog is smaller than
  most providers' and its lyrics are unsynced (plain text), and leaving it
  on makes core query it alongside your main lyrics provider on every track.
  Enable it if you'd like JioSaavn lyrics as an option.

## Plugin Repository

Install directly from the Nuclear Plugin Store. 

Alternatively, you can manually install the latest release from [nuclear-plugin-jiosaavn](https://github.com/Sosuke-Kyouma/nuclear-plugin-jiosaavn).

For issues and feature requests, visit [the issue tracker](https://github.com/Sosuke-Kyouma/nuclear-plugin-jiosaavn/issues).

> **Disclaimer:** Unofficial plugin. Not affiliated with, endorsed by, or
> sponsored by JioSaavn. It uses JioSaavn's undocumented internal web APIs,
> which may change or break without notice.
