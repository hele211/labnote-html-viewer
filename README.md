# Labnote HTML Viewer

Open `.html` files from your vault in a tab, with their scripts running. Interactive figures, 3D views and small tools work, and each page is kept in a sandbox. Desktop only.

## Use

Turn the plugin on, then click an `.html` file in the file list. Turn off other HTML viewer plugins first, because only one plugin can handle `.html` files.

## Links from a page to your vault

Write paths from the folder the page is in, with spaces as `%20`.

| Link in the page | What happens |
| --- | --- |
| `note.md`, `../folder/note.md` | Opens the note in a new tab |
| `note.md#Heading`, `note.md#^block-id` | Opens the note at that place |
| `Name.base#View`, `map.canvas`, `paper.pdf`, images, other pages | Opens the file |
| `data.csv`, `.xlsx`, `.docx` and similar | Opens in your default app |
| `https://...`, `mailto:...` | Opens in your browser or mail app |
| `[[note]]`, `obsidian://...`, paths starting with `/` | Nothing |

Obsidian does not index links inside HTML files, so they are not updated when you rename a note.

## What a page can and cannot do

Each page runs in a sandboxed frame without `allow-same-origin`.

- It cannot reach the app around it, read your notes, open pop-ups or take over the window.
- It can run its own scripts, use the internet, show dialogs, offer a download and write to the clipboard when you click.
- It can read the images, scripts and style sheets that its HTML names from its own folder and below, and could send them over the network. Open pages you trust.
- `localStorage` is saved for each page in the plugin's `data.json`. Cookies are not available.
- The viewer adds one short script of its own to the top of each page, so that links and `localStorage` work. It is the `pageBridge` function in `main.js`; nothing is downloaded.
- Put CSS inside the page. Style sheets from other sites may be blocked.
- Keyboard shortcuts and search may not work while the cursor is inside a page.

## Network use and privacy

The plugin makes no network requests of its own and collects no data. A page you open may load content from the internet, as it would in a browser.

## Install by hand

Copy `main.js`, `manifest.json` and `styles.css` into `<vault>/.obsidian/plugins/labnote-html-viewer/`, then turn the plugin on in Settings > Community plugins.

## License

MIT
