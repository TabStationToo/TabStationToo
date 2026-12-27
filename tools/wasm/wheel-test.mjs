#!/usr/bin/env node
// SPDX-FileCopyrightText: 2002-2026 PCSX2 Dev Team
// SPDX-License-Identifier: GPL-3.0+

// Tests the racing wheels on the PS2's USB ports (docs/web-port/UI-SPEC.md §20, pcsx2-wasm/web/wheel.js). Boots a
// BIOS in headless Chrome with a mocked WebHID and Gamepad API, plugs wheels in with the mouse, writes force feedback
// commands to the emulator's ring as a game would and reads what reaches the wheel. No game and no real wheel are
// involved: both stay manual checks. No dependencies: Node 22+ (global WebSocket), Python 3 (tools/wasm/serve.py) and
// Chrome. A BIOS comes from you.
//
//   node tools/wasm/wheel-test.mjs --root build-wasm/bin --bios-dir DIR --bios FILE
//        [--port 8173] [--timeout 120] [--chrome PATH] [--shots DIR]
//
// Passes (exit 0) when every check holds. --shots saves pictures of the page. Chrome runs muted with a throwaway
// profile, removed at exit.

import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, "../..");

function parseArgs(argv) {
	const guess = ["/usr/bin/google-chrome", "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"].find(existsSync);
	const opts = { root: path.join(REPO, "build-wasm/bin"), biosDir: null, bios: null, port: 8173, timeout: 120, shots: null,
		chrome: process.env.CHROME || guess || "google-chrome" };
	for (let i = 0; i < argv.length; i++) {
		const a = argv[i];
		if (a === "--root") opts.root = path.resolve(argv[++i]);
		else if (a === "--bios-dir") opts.biosDir = path.resolve(argv[++i]);
		else if (a === "--bios") opts.bios = argv[++i];
		else if (a === "--port") opts.port = Number(argv[++i]);
		else if (a === "--timeout") opts.timeout = Number(argv[++i]);
		else if (a === "--chrome") opts.chrome = argv[++i];
		else if (a === "--shots") opts.shots = path.resolve(argv[++i]);
		else throw new Error(`unknown argument ${a}`);
	}
	if (!opts.biosDir || !opts.bios) throw new Error("--bios-dir and --bios are required");
	if (!existsSync(path.join(opts.root, "index.html"))) throw new Error("--root must hold a build (index.html)");
	return opts;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Runs before the page's own scripts: the mocks, and what the emulator prints.
const MOCKS = `(() => {
	const t = window.__test = { pads: [], padReads: 0, sent: [], fed: [], log: [], pick: [], allowed: [] };
	navigator.getGamepads = () => { t.padReads++; return t.pads; };
	// reports: the ids of the output reports of the device's one collection
	t.device = (productId, productName, reports) => ({
		vendorId: 0x046d, productId, productName, opened: false,
		collections: [{ children: [], outputReports: reports.map((reportId) => ({ reportId, items: [{ reportSize: 8, reportCount: 7 }] })) }],
		async open() { this.opened = true; },
		async close() { this.opened = false; t.sent.push({ dev: this, closed: true }); },
		async sendReport(id, data) { t.sent.push({ dev: this, id, bytes: [...data] }); },
	});
	const hid = Object.assign(new EventTarget(), { getDevices: async () => t.allowed, requestDevice: async () => t.pick });
	Object.defineProperty(navigator, 'hid', { value: hid, configurable: true });
	let module;
	Object.defineProperty(window, 'Module', { configurable: true, get: () => module, set: (m) => {
		for (const k of ['print', 'printErr']) {
			const f = m[k];
			m[k] = (...a) => { t.log.push(a.join(' ')); return f && f(...a); };
		}
		module = m;
	} });
	// A game's force feedback command: the ring's one producer is idle here, as the BIOS uses no wheel.
	t.game = (bytes, port = 0) => {
		const buffer = Module.HEAPU8.buffer, at = Module._pcsx2web_ffb_ring() >>> 0;
		const header = new Int32Array(buffer, at, 4);
		const head = Atomics.load(header, 0) >>> 0;
		new Uint8Array(buffer, at + 16 + (head % header[3]) * 8, 8).set([...bytes, port]);
		Atomics.store(header, 0, (head + 1) | 0);
	};
})()`;

// Runs in the page with USB 1 holding a Driving Force Pro. Returns { name: ok } for every check.
const TEST = `(async () => {
	const t = window.__test;
	const wait = (ms) => new Promise((r) => setTimeout(r, ms));
	const type = (v) => document.querySelector('input[name="usb-type"][value="' + v + '"]').click();
	const unit = () => document.getElementById('wheel-1');
	const status = () => unit().querySelector('.pad-status').textContent;
	const connect = async (...list) => { t.pick = list; unit().querySelector('.wheel-ffb-btn').click(); await wait(300); };
	const key = (kind, code, on = window) => on.dispatchEvent(new KeyboardEvent(kind, { code, key: code, bubbles: true, cancelable: true }));
	const spot = (name) => [...unit().querySelectorAll('.pad-spot')].find((b) => !b.hidden && b.title.startsWith(name + ':'));
	const fedNow = async (ms) => { t.fed = []; await wait(ms); return Object.fromEntries(t.fed.map((f) => [f.bind, f.value])); };
	const feed = Module._pcsx2web_wheel;
	Module._pcsx2web_wheel = (port, bind, value) => {
		const ok = feed(port, bind, value);
		if (ok)
			t.fed.push({ port, bind, value });
		return ok;
	};
	const r = {};

	r['the emulator plugs the wheel in'] = t.log.some((l) => /USB port 1: Driving Force Pro/.test(l));

	// Force feedback.
	const vendor = t.device(0xc266, 'G923', [0x11]), plain = t.device(0xc266, 'G923', []), wheel = t.device(0xc266, 'G923', [0]);
	await connect(plain, vendor, wheel);
	r['of several HID interfaces, the one that takes the commands is used'] = t.sent.length > 0 && t.sent.every((s) => s.dev === wheel);
	r['connecting stops all forces, puts the spring on and sets 200 degrees'] =
		JSON.stringify(t.sent.map((s) => s.bytes.slice(0, 2))) === '[[243,0],[244,0],[248,2]]';
	t.sent = [];
	for (let i = 0; i < 40; i++)
		t.game([0x11, 0, i, 0, 0, 0, 0]);
	for (const x of [0x01, 0x05, 0x06, 0x09, 0x0a, 0x10, 0x11, 0x12, 0x81])
		t.game([0xf8, x, 0, 0, 0, 0, 0]);
	t.game([0xf8, 0x03, 0, 0, 0, 0, 0]);
	t.game([0x11, 0, 99, 0, 0, 0, 0], 1);
	await wait(900);
	r["a game's commands arrive as they are, in order, only at their port"] =
		t.sent.filter((s) => s.bytes[0] === 0x11).map((s) => s.bytes[2]).join() === Array.from({ length: 40 }, (_, i) => i).join();
	r['commands that change the mode are held back, the 900 degrees one is not'] =
		t.sent.filter((s) => s.bytes[0] === 0xf8).map((s) => s.bytes[1]).join() === '3';
	await connect(); // stop
	await wait(200);
	r['stopping lets go of the wheel'] = !wheel.opened && t.sent.at(-1).closed === true;
	await connect(t.device(0xc262, 'G920', [0]));
	r['a wheel without the classic commands is refused'] = /does not take/.test(unit().querySelector('.wheel-ffb-name').textContent);

	// The controls.
	const gp = { index: 0, id: 'Test Wheel (Vendor: 046d Product: c24f)', connected: true, mapping: '', timestamp: 1,
		axes: [0, 1, 1, 1.2857], buttons: Array.from({ length: 12 }, () => ({ pressed: false, touched: false, value: 0 })) };
	t.pads = [gp];
	const map = async (name, on, off) => { spot(name).click(); await wait(80); on(); await wait(80); off(); await wait(80); };
	await map('Steer left', () => { gp.axes[0] = -0.7; }, () => { gp.axes[0] = 0; });
	await map('Steer right', () => { gp.axes[0] = 0.7; }, () => { gp.axes[0] = 0; });
	await map('Gas', () => { gp.axes[1] = -0.2; }, () => { gp.axes[1] = 1; });
	await map('D-pad up', () => { gp.axes[3] = -1; }, () => { gp.axes[3] = 1.2857; });
	await map('Cross', () => key('keydown', 'KeyZ'), () => key('keyup', 'KeyZ'));
	r['mapping says what plays a control'] = status() === 'Cross: the Z key.';
	gp.axes = [-0.5, -1, 1, -1];
	key('keydown', 'KeyZ');
	const held = await fedNow(1200);
	r['steering, gas, D-pad and a key reach the emulated wheel'] = Math.abs(held[0] - 0.5) < 0.01 && held[2] === 1 && held[4] === 1 && held[8] === 1;
	gp.axes = [0, 1, 1, 1.2857];
	key('keyup', 'KeyZ');
	const free = await fedNow(1200);
	r['letting go releases them'] = Object.keys(free).length === 22 && Object.values(free).every((v) => v === 0);

	const field = document.body.appendChild(document.createElement('input'));
	key('keydown', 'KeyZ', field);
	const typed = await fedNow(100);
	key('keyup', 'KeyZ', field);
	field.remove();
	r['typing in a text field does not play the wheel'] = !typed[8];

	spot('Square').click();
	const listening = /Press a key/.test(status());
	document.getElementById('pads').dispatchEvent(new PointerEvent('pointerdown', { bubbles: true }));
	const byClick = !/Press a key/.test(status());
	spot('Square').click();
	key('keydown', 'Tab');
	r['a click elsewhere or Tab stops mapping'] = listening && byClick && !/Press a key/.test(status());

	await map('Cross', () => key('keydown', 'KeyX'), () => key('keyup', 'KeyX'));
	type(3);
	await wait(200);
	r['another wheel type drops the old status line'] = !/Cross/.test(status()) && /GT Force/.test(unit().querySelector('.pad-title').textContent);

	// Nothing polls without a wheel.
	type(-1);
	await wait(600);
	r['the emulator pulls the wheel out'] = !unit() && t.log.some((l) => /USB port 1: none/.test(l));
	t.pads = [];
	t.padReads = 0;
	await wait(500);
	r['nothing polls after the wheel is pulled out'] = t.padReads === 0;
	type(0);
	await wait(300);
	r['plugging one in again starts it'] = t.padReads > 0;
	return r;
})()`;

async function main() {
	const opts = parseArgs(process.argv.slice(2));
	const work = mkdtempSync(path.join(tmpdir(), "tabstationtoo-wheel-"));
	const children = [];
	const cleanup = () => {
		for (const c of children) if (c.exitCode === null && c.signalCode === null) c.kill("SIGKILL");
		rmSync(work, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
	};
	process.on("SIGINT", () => { cleanup(); process.exit(130); });
	let status = 1;
	try {
		const origin = `http://127.0.0.1:${opts.port}`;
		children.push(spawn("python3", [path.join(REPO, "tools/wasm/serve.py"), "--port", String(opts.port), "--quiet",
			"--bios-dir", opts.biosDir, opts.root], { stdio: ["ignore", "ignore", "inherit"] }));
		const chrome = spawn(opts.chrome, ["--headless=new", `--user-data-dir=${path.join(work, "profile")}`, "--remote-debugging-port=0",
			"--no-first-run", "--no-default-browser-check", "--disable-extensions", "--disable-background-networking", "--window-size=1440,1000",
			"--mute-audio", "--autoplay-policy=no-user-gesture-required", "about:blank"], { stdio: ["ignore", "ignore", "pipe"] });
		children.push(chrome);
		let stderr = "";
		const wsUrl = await new Promise((resolve, reject) => {
			const timer = setTimeout(() => reject(new Error("Chrome did not print its DevTools URL")), 15000);
			chrome.stderr.on("data", (d) => {
				stderr += d.toString();
				const m = stderr.match(/DevTools listening on (ws:\/\/\S+)/);
				if (m) { clearTimeout(timer); resolve(m[1]); }
			});
			chrome.on("exit", (code) => reject(new Error(`Chrome exited early (${code}): ${stderr}`)));
		});
		const ws = new WebSocket(wsUrl);
		await new Promise((resolve, reject) => { ws.onopen = resolve; ws.onerror = reject; });
		let nextId = 1;
		const pending = new Map();
		const errors = [];
		ws.addEventListener("message", (ev) => {
			const msg = JSON.parse(ev.data);
			if (msg.id && pending.has(msg.id)) {
				const { resolve, reject } = pending.get(msg.id);
				pending.delete(msg.id);
				if (msg.error) reject(new Error(msg.error.message)); else resolve(msg.result);
			} else if (msg.method === "Runtime.exceptionThrown") {
				const d = msg.params.exceptionDetails;
				errors.push(`uncaught: ${d.exception?.description ?? d.text}`);
			}
		});
		const send = (method, params = {}, sessionId) => new Promise((resolve, reject) => {
			const id = nextId++;
			pending.set(id, { resolve, reject });
			ws.send(JSON.stringify({ id, method, params, sessionId }));
		});
		for (let i = 0; i < 100; i++) {
			try { if ((await fetch(`${origin}/index.html`)).ok) break; } catch { /* not up yet */ }
			await sleep(100);
		}
		const { targetId } = await send("Target.createTarget", { url: "about:blank" });
		const { sessionId } = await send("Target.attachToTarget", { targetId, flatten: true });
		await send("Runtime.enable", {}, sessionId);
		await send("Page.enable", {}, sessionId);
		await send("Page.addScriptToEvaluateOnNewDocument", { source: MOCKS }, sessionId);
		const evaluate = async (expression) => {
			const r = await send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true }, sessionId);
			if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description ?? r.exceptionDetails.text);
			return r.result.value;
		};
		const boot = async () => {
			await send("Page.navigate", { url: `${origin}/index.html?bios=dev-bios/${encodeURIComponent(opts.bios)}&renderer=sw&mute=1` }, sessionId);
			const deadline = Date.now() + opts.timeout * 1000;
			while (Date.now() < deadline) {
				await sleep(500);
				const state = await evaluate("document.body && document.body.dataset.state").catch(() => null);
				if (state === "running") return;
				if (state === "failed" || state === "dead" || state === "unsupported") throw new Error(`the page went to ${state}`);
			}
			throw new Error("the PS2 did not start in time");
		};
		const click = async (selector) => { // a real press, so that an open menu closes as it does for a user
			const [x, y] = await evaluate(`(() => { const r = document.querySelector(${JSON.stringify(selector)}).getBoundingClientRect(); return [r.x + r.width / 2, r.y + r.height / 2]; })()`);
			for (const type of ["mouseMoved", "mousePressed", "mouseReleased"])
				await send("Input.dispatchMouseEvent", { type, x, y, button: type === "mouseMoved" ? "none" : "left", clickCount: 1 }, sessionId);
			await sleep(150);
		};
		const shot = async (name) => {
			if (!opts.shots) return;
			mkdirSync(opts.shots, { recursive: true });
			const r = await send("Page.captureScreenshot", { format: "png" }, sessionId);
			writeFileSync(path.join(opts.shots, `${name}.png`), Buffer.from(r.data, "base64"));
		};

		const results = [];
		const check = (name, ok) => results.push([name, !!ok]);
		const menu = () => evaluate("document.getElementById('usb-menu').matches(':popover-open') && document.getElementById('usb-menu-title').textContent");
		await boot();
		check("nothing polls without a wheel", await evaluate("(async () => { window.__test.padReads = 0; await new Promise((r) => setTimeout(r, 500)); return window.__test.padReads === 0; })()"));
		await evaluate("document.getElementById('usb-1').scrollIntoView({ block: 'center' })");
		await sleep(200);
		await click("#usb-1");
		check("a socket opens its menu", await menu() === "USB 1");
		await shot("menu");
		await click("#usb-1");
		check("the same socket closes it", await menu() === false);
		await click("#usb-1");
		await click("#usb-2");
		check("the other socket shows its own", await menu() === "USB 2");
		await click("#usb-1");
		await click('#usb-choice label:has(input[value="1"])');
		await evaluate("document.getElementById('usb-menu').hidePopover()");
		await sleep(600);
		results.push(...Object.entries(await evaluate(TEST)));
		await evaluate("document.getElementById('wheel-1').scrollIntoView({ block: 'center' })");
		await sleep(200);
		await shot("wheel");
		await boot();
		await sleep(300);
		check("a reload plugs the wheel in again", await evaluate("document.getElementById('wheel-1')?.dataset.type === '0' && window.__test.log.some((l) => /USB port 1: Driving Force/.test(l))"));
		check("no uncaught exceptions", errors.length === 0);
		for (const [name, ok] of results) console.log(`  ${ok ? "pass" : "FAIL"}  ${name}`);
		for (const e of errors) console.log(`  error: ${e}`);
		status = results.every(([, ok]) => ok) ? 0 : 1;
		await send("Browser.close").catch(() => {});
		ws.close();
		await Promise.race([new Promise((res) => chrome.on("exit", res)), sleep(5000)]);
	} finally {
		cleanup();
	}
	process.exit(status);
}

main().catch((e) => { console.error(e); process.exit(2); });
