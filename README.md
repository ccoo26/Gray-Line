# Gray Line

**Open it here: https://ccoo26.github.io/Gray-Line/**

Gray Line is a free, live world clock that runs in any browser. It shows where it is day and night right now, with the gray line (sunrise and sunset) between them, plus optional layers for weather, radar, satellites, the ISS, the moon, live air traffic, ham radio spots and more. Nothing to install, and no subscription. Made by Carson Coordes.

## Your data stays on your device

- **No accounts, no sign-up, no tracking.**
- Your settings, location, call sign and pins are saved **only in your own browser, on your own device** (browser local storage). Gray Line never collects them, and nobody else can see them.
- To show live data, the map asks free public services for it directly. For example, your weather is looked up using your location, and PSK Reporter and WSPR spots are looked up using your call sign. Only what's needed for that lookup is sent, and only if you turn that layer on.
- To erase everything Gray Line saved, clear this site's data in your browser settings.

## Files in this repository

`index.html` is the whole Gray Line app in a single file. You can also download it and open it straight from your computer.

`iss.html` is the small player page the ISS live view window uses, because YouTube won't play inside a page opened from a file.

`worker.js` is the free Cloudflare Worker that relays live flight data and a few other feeds that browsers can't reach directly. It keeps no personal data.

`admin0.txt` and `admin1.txt` are country and state/province border lines for Gray Line's border layers, simplified from Natural Earth (public domain). Format: lines separated by `;`, each line is `lon,lat` in hundredths of a degree followed by deltas.
