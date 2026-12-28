'use strict';

/*
 * Opens .html files with their scripts running inside a sandboxed iframe.
 *
 * The sandbox has no "allow-same-origin", so each page gets its own throwaway
 * origin: it cannot reach Obsidian, the vault or the disk. Never add
 * allow-same-origin, allow-popups or allow-top-navigation to SANDBOX.
 *
 * Everything a page sends back is untrusted and is checked here.
 */

const obsidian = require('obsidian');

const VIEW_TYPE = 'labnote-html-view';
const SANDBOX = 'allow-scripts allow-modals allow-forms allow-downloads';
const MAX_STORE = 5 * 1024 * 1024; // characters saved per page

// File types a link in a page may open.
const OPEN_IN_OBSIDIAN = ['html', 'htm', 'md', 'pdf', 'png', 'jpg', 'jpeg', 'gif', 'webp', 'svg', 'canvas', 'base'];
const OPEN_IN_APP = ['csv', 'tsv', 'xlsx', 'docx', 'pptx', 'txt', 'json'];

// File types stored beside a page that are copied into it.
const INLINE_MIME = {
	png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif',
	webp: 'image/webp', svg: 'image/svg+xml', js: 'text/javascript;charset=utf-8', css: 'text/css',
};

// Resolves a relative reference against the page's folder. With `inside`, the
// result may not climb out of that folder.
const resolvePath = (file, ref, inside) => {
	let rel;
	try { rel = decodeURIComponent(ref.split(/[?#]/)[0]); } catch { return null; }
	if (!rel || /^([a-z][a-z0-9+.-]*:|\/)/i.test(rel)) return null;

	const folder = file.parent ? file.parent.path : '/';
	const parts = folder === '/' ? [] : folder.split('/');
	const depth = parts.length;
	for (const part of rel.split('/')) {
		if (part === '' || part === '.') continue;
		if (part === '..') {
			if (parts.length === 0 || (inside && parts.length <= depth)) return null;
			parts.pop();
		} else {
			parts.push(part);
		}
	}
	return parts.join('/');
};

// The "#..." part of a link, decoded, or '' if there is none.
const linkAnchor = (href) => {
	const at = href.indexOf('#');
	if (at < 0 || at === href.length - 1) return '';
	try { return '#' + decodeURIComponent(href.slice(at + 1)); } catch { return ''; }
};

// Runs inside the sandboxed page, before the page's own scripts.
const pageBridge = (saved) => {
	const send = (message) => window.parent.postMessage(message, '*');

	// A sandboxed page may not use real browser storage, so stand in for it.
	const makeStorage = (initial, changed) => {
		const map = new Map(Object.entries(initial));
		return {
			get length() { return map.size; },
			key: (i) => Array.from(map.keys())[i] ?? null,
			getItem: (k) => (map.has(String(k)) ? map.get(String(k)) : null),
			setItem: (k, v) => { map.set(String(k), String(v)); changed(map); },
			removeItem: (k) => { map.delete(String(k)); changed(map); },
			clear: () => { map.clear(); changed(map); },
		};
	};
	const local = makeStorage(saved, (map) => send({ shv: 'store', data: Object.fromEntries(map) }));
	const session = makeStorage({}, () => {});
	Object.defineProperty(window, 'localStorage', { configurable: true, get: () => local });
	Object.defineProperty(window, 'sessionStorage', { configurable: true, get: () => session });

	// A page loaded in a hidden tab still has no size, and no resize event follows
	// when it gets one. Send one, so drawings appear.
	if (!window.innerWidth) {
		const wait = () => {
			if (window.innerWidth) window.dispatchEvent(new Event('resize'));
			else window.requestAnimationFrame(wait);
		};
		window.addEventListener('load', wait);
	}

	// Links would resolve against Obsidian's own address, so handle them here.
	window.addEventListener('click', (event) => {
		const link = event.target.closest && event.target.closest('a[href]');
		if (!link || event.defaultPrevented || link.hasAttribute('download')) return;
		const href = link.getAttribute('href');
		if (/^(blob|data|javascript):/i.test(href)) return;
		event.preventDefault();
		if (href.startsWith('#')) location.hash = href;
		else send({ shv: 'open', href });
	});
};

class HtmlView extends obsidian.FileView {
	constructor(leaf, plugin) {
		super(leaf);
		this.plugin = plugin;
		this.turn = 0;
		this.release = null;
	}

	getViewType() { return VIEW_TYPE; }
	getIcon() { return 'code'; }
	canAcceptExtension(extension) { return extension === 'html' || extension === 'htm'; }

	async onOpen() {
		this.contentEl.classList.add('labnote-html-viewer');
		this.registerEvent(this.app.vault.on('modify', (file) => {
			if (file === this.file) this.render();
		}));
		// A tab moved to a pop-out window needs its frame and listener rebuilt.
		if (this.contentEl.onWindowMigrated) {
			this.register(this.contentEl.onWindowMigrated(() => this.render()));
		}
	}

	async onLoadFile() { await this.render(); }
	async onUnloadFile() { this.clear(); }
	async onClose() { this.clear(); }

	clear() {
		this.turn++;
		if (this.release) this.release();
		this.release = null;
		this.contentEl.empty();
	}

	async render() {
		const file = this.file;
		if (!file) return;
		const turn = ++this.turn;
		const html = await this.buildPage(file);
		if (turn !== this.turn) return; // another file was opened meanwhile
		this.clear();

		const doc = this.contentEl.ownerDocument;
		const win = doc.defaultView;
		const frame = doc.createElement('iframe');
		frame.setAttribute('sandbox', SANDBOX); // must be set before srcdoc
		frame.setAttribute('allow', 'clipboard-write; fullscreen');

		const onMessage = (event) => {
			if (event.source === frame.contentWindow) this.onPageMessage(file, event.data, win);
		};
		win.addEventListener('message', onMessage);
		this.release = () => win.removeEventListener('message', onMessage);
		this.contentEl.appendChild(frame);

		// Load the page only after the empty frame has its size. Otherwise its
		// scripts can measure 0 x 0 and leave drawings blank.
		win.requestAnimationFrame(() => win.requestAnimationFrame(() => {
			if (frame.isConnected) frame.srcdoc = html;
		}));
	}

	async buildPage(file) {
		const source = await this.app.vault.read(file);
		const doc = new DOMParser().parseFromString(source, 'text/html');
		await this.inlineLocalFiles(doc, file);

		// The viewer's own helper, pageBridge above, goes first in the page, for
		// links and saved data. It is fixed code from this file, written into the
		// text of the sandboxed page. Nothing is downloaded, and it is never part
		// of the app's own document.
		const saved = JSON.stringify(JSON.stringify(this.plugin.store[file.path] || {})).replace(/</g, '\\u003c');
		const bridge = `<script>(${pageBridge.toString()})(JSON.parse(${saved}));</script>`;
		doc.head.prepend(doc.createComment('labnote-bridge'));
		const html = doc.documentElement.outerHTML.replace('<!--labnote-bridge-->', () => bridge);

		return (doc.doctype ? '<!DOCTYPE html>\n' : '') + html;
	}

	// The page cannot read the vault, so copy in the images, scripts and styles
	// it loads from its own folder.
	async inlineLocalFiles(doc, file) {
		const elements = doc.querySelectorAll(
			'img[src], source[src], video[src], audio[src], script[src], link[rel~="stylesheet"][href]');
		for (const element of Array.from(elements)) {
			const isLink = element.tagName === 'LINK';
			const attribute = isLink ? 'href' : 'src';
			const path = resolvePath(file, element.getAttribute(attribute), true);
			const asset = path && this.app.vault.getAbstractFileByPath(path);
			if (!(asset instanceof obsidian.TFile)) continue;
			const mime = INLINE_MIME[asset.extension.toLowerCase()];
			if (!mime) continue;

			if (isLink) {
				// Obsidian allows <style> blocks but not data: stylesheets.
				const style = doc.createElement('style');
				style.textContent = await this.app.vault.read(asset);
				element.replaceWith(style);
			} else {
				const data = obsidian.arrayBufferToBase64(await this.app.vault.readBinary(asset));
				element.setAttribute(attribute, `data:${mime};base64,${data}`);
			}
		}
	}

	onPageMessage(file, message, win) {
		if (!message || typeof message !== 'object') return;
		if (message.shv === 'store') {
			this.plugin.savePageData(file.path, message.data);
		} else if (message.shv === 'open' && typeof message.href === 'string') {
			// Follow a link only when the user has just clicked.
			if (win.navigator.userActivation && win.navigator.userActivation.isActive) {
				this.openLink(file, message.href, win);
			}
		}
	}

	openLink(file, href, win) {
		if (/^(https?|mailto):/i.test(href)) {
			win.open(href, '_blank');
			return;
		}
		const path = resolvePath(file, href, false);
		const target = path && this.app.vault.getAbstractFileByPath(path);
		if (!(target instanceof obsidian.TFile)) return;
		const extension = target.extension.toLowerCase();
		if (OPEN_IN_OBSIDIAN.includes(extension)) {
			// Obsidian itself goes to a "#Heading", "#^block" or base "#View".
			const anchor = linkAnchor(href);
			if (anchor && !target.path.includes('#')) {
				this.app.workspace.openLinkText(target.path + anchor, file.path, 'tab');
			} else {
				this.app.workspace.getLeaf('tab').openFile(target);
			}
		} else if (OPEN_IN_APP.includes(extension)) {
			this.app.openWithDefaultApp(target.path);
		}
	}
}

module.exports = class LabnoteHtmlViewer extends obsidian.Plugin {
	async onload() {
		this.store = (await this.loadData()) || {};
		this.saving = Promise.resolve();
		this.queued = false;

		this.registerView(VIEW_TYPE, (leaf) => new HtmlView(leaf, this));
		try {
			this.registerExtensions(['html', 'htm'], VIEW_TYPE);
		} catch {
			new obsidian.Notice('Labnote HTML Viewer: turn off the other HTML plugin, then reload Obsidian.');
		}

		// Keep a page's saved data when the file is renamed or moved.
		this.registerEvent(this.app.vault.on('rename', (file, oldPath) => {
			if (!this.store[oldPath]) return;
			this.store[file.path] = this.store[oldPath];
			delete this.store[oldPath];
			this.queueSave();
		}));
	}

	// data.json changed on disk, for example through file sync.
	async onExternalSettingsChange() {
		this.store = (await this.loadData()) || {};
	}

	savePageData(path, data) {
		if (!data || typeof data !== 'object' || Array.isArray(data)) return;
		let size = 0;
		for (const [key, value] of Object.entries(data)) {
			if (typeof value !== 'string') return;
			size += key.length + value.length;
		}
		if (size > MAX_STORE) {
			new obsidian.Notice(`${path}: too much data to save.`);
			return;
		}
		if (size === 0) delete this.store[path];
		else this.store[path] = data;
		this.queueSave();
	}

	queueSave() {
		if (this.queued) return;
		this.queued = true;
		this.saving = this.saving
			.then(() => {
				this.queued = false;
				return this.saveData(this.store);
			})
			.catch((error) => {
				console.error(error);
				new obsidian.Notice('Labnote HTML Viewer could not save page data.');
			});
	}
};
