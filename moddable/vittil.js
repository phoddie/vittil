/*
 * Vittil for Moddable: crash reports from ESP32 devices. See README.md.
 *
 *   import Vittil from "vittil";
 *   Vittil.start({ key, version, send });  // send(url, headers, body) -> status or response
 *   trace("sensor: calibrated\n");          // kept as the report's log tail
 *
 * A JavaScript failure (unhandled exception or rejection, memory full) is
 * caught by the XS abort hook and saved to flash; a native crash is kept by
 * the Vittil ESP-IDF component in RTC memory. The next start sends both
 * through the app's own send.
 */

import resetReason from "resetReason";

function nativeSummary() { return native("xs_vittil_summary").call(this); }
function nativeSummaryClear() { return native("xs_vittil_summary_clear").call(this); }
function nativeLogLine(line) { return native("xs_vittil_log_line").call(this, line); }
function nativeFrames() { return native("xs_vittil_frames").call(this); }
function nativeUptime() { return native("xs_vittil_uptime").call(this); }
function nativeDeviceId() { return native("xs_vittil_device_id").call(this); }

const DOMAIN = "vittil";
const LOG_MAX = 1024;
const LINE_MAX = 256;		// a trace() line still waiting for its newline
const STACK_MAX = 1536;
const SERVER = "https://app.vittil.io";

/* esp_reset_reason_t in order, named as the C SDK names them. */
const RESETS = Object.freeze(["UNKNOWN", "POWERON", "EXT", "SW", "PANIC", "INT_WDT", "TASK_WDT", "WDT", "DEEPSLEEP",
	"BROWNOUT", "SDIO", "USB", "JTAG", "EFUSE", "PWR_GLITCH", "CPU_LOCKUP"]);

let store;		// open for the life of the app: the hook must not open it
let options;
let prior;		// an abort the app set before start
let eventId;	// made at start, written as is at a failure; the device id joins it at send time
let tail = "";	// the log tail, kept whole so the hook writes it without building it
let pending = "";	// trace() prints no newline of its own: the text after the last one waits here
let captured = false;	// the first failure of a boot is the record; what it sets off is not
let delivering = false;
let started;	// the Promise start() returned

function hex32() {
	return ((Math.random() * 0x100000000) >>> 0).toString(16).padStart(8, "0");
}

function stackOf(exception) {
	if (exception === undefined)
		return undefined;
	if (exception instanceof Error)
		return String(exception.stack ?? `${exception.name}: ${exception.message}`).slice(0, STACK_MAX);
	return `thrown: ${String(exception)}`.slice(0, STACK_MAX);
}

/* Strings that already exist go first, so memory full still leaves a
 * record; the stack and the time come after, each allowed to fail. */
function capture(message, exception) {
	const up = String(nativeUptime());	// the moment of the failure, before the writes
	store.write("event", eventId);
	store.write("log", tail);
	store.write("kind", message);		// a record exists once kind is written
	try { store.write("stack", stackOf(exception) ?? ""); } catch {}
	try { store.write("frames", nativeFrames() ?? ""); } catch {}	// vittil.c bounds it (VT_OUT): no copy made here
	try { store.write("at", String(Date.now())); } catch {}
	try { store.write("up", up); } catch {}
}

function keep(line) {
	tail = (tail + line + "\n").slice(-LOG_MAX);
	nativeLogLine(line);		// a native crash's summary carries it too
}

/* What trace() printed, split into lines as the console shows them. */
function heard(text) {
	const lines = (pending + text).split("\n");
	pending = lines.pop().slice(-LINE_MAX);
	for (const line of lines) {
		const clean = line.endsWith("\r") ? line.slice(0, -1) : line;
		if (clean)
			keep(clean);
	}
}

/* The app's trace() is its log: start() puts this in front of it, so every
 * line still prints and is also kept for the report. */
function tapTrace() {
	const original = globalThis.trace;
	if (typeof original !== "function")
		return;
	function trace(...args) {
		try {
			for (const arg of args)
				heard(String(arg));
		}
		catch {}
		return original.apply(this, args);
	}
	for (const name of ["left", "center", "right"])	// xsbug's conversations
		if (original[name])
			trace[name] = original[name];
	globalThis.trace = trace;
}

function onAbort(message, exception) {
	if (!captured) {
		captured = true;
		try { capture(message, exception); } catch {}
	}
	return prior?.call(globalThis, message, exception);
}

function readRecord() {
	const kind = store.read("kind");
	if (kind === undefined)
		return;
	return {
		kind,
		event: store.read("event"),
		stack: store.read("stack"),
		frames: store.read("frames"),
		log: store.read("log"),
		at: store.read("at"),
		up: store.read("up"),
	};
}

function clearRecord() {
	for (const key of ["kind", "event", "stack", "frames", "log", "at", "up"])
		store.delete(key);
}

function facts(event, build) {
	const id = nativeDeviceId() ?? "";
	const body = {
		device_id: id,
		fw_version: options.version,
		reset_reason: RESETS[resetReason().reason] ?? "UNKNOWN",
		event_id: `${id}-${event}`,
		runtime: "moddable",
	};
	if (build)
		body.build_id = build;		// the service takes no empty id
	return body;
}

function bodyOf(record) {
	const at = Number(record.at);
	const body = facts(record.event, options.build ?? "");
	body.js_error = record.kind;
	if (record.stack)
		body.js_stack = record.stack;
	if (record.frames)
		body.js_frames = record.frames;
	if (record.log)
		body.log = record.log;
	if (Number(record.up) > 0)
		body.uptime_ms = Math.floor(Number(record.up));
	if (at > 1577836800000)		// the clock was set (after 2020)
		body.at = Math.floor(at / 1000);
	return JSON.stringify(body);
}

/* A native crash: the component's summary as the C SDK sends it, its event
 * id from the summary's CRC32 so a retry is the same crash. */
function summaryBodyOf(summary) {
	const body = facts(`s${summary.crc.toString(16).padStart(8, "0")}`, summary.build);
	if (summary.uptime > 0)
		body.uptime_ms = summary.uptime;
	body.summary_b64 = new Uint8Array(summary.bytes).toBase64();
	return JSON.stringify(body);
}

function statusOf(answer) {
	if (typeof answer === "number")
		return answer;
	return answer?.status;
}

/* 2xx is delivered; any other 4xx but 429 is the server's final answer, so
 * the report is dropped instead of sent forever; anything else is kept for
 * the next flush or start. */
function settled(status) {
	return status >= 200 && status < 500 && status !== 429;
}

//  send that throws (no network, no route, TLS) is kept for the next try
async function post(body) {
	const headers = { "Authorization": `Bearer ${options.key}`, "Content-Type": "application/json" };
	try {
		return statusOf(await options.send(`${options.server ?? SERVER}/api/crashes`, headers, body));
	}
	catch {
	}
}

/* The JavaScript record first, then a native crash's summary; the status
 * of the last post, undefined when nothing waited or the send failed. */
async function deliver() {
	if (delivering)
		return;
	delivering = true;
	try {
		let status;
		const record = readRecord();
		if (record) {
			status = await post(bodyOf(record));
			if (settled(status))
				clearRecord();
		}
		const summary = nativeSummary();
		if (summary) {
			status = await post(summaryBodyOf(summary));
			if (settled(status))
				nativeSummaryClear();
		}
		return status;
	}
	finally {
		delivering = false;
	}
}

const Vittil = {
	start(opts) {
		if (started)
			return started;
		if (typeof opts?.key !== "string" || typeof opts?.version !== "string" || !opts.version || typeof opts?.send !== "function")
			throw new TypeError("Vittil.start needs { key, version, send }");
		options = opts;
		store = device.keyValue.open({ path: DOMAIN, format: "string" });
		eventId = hex32();
		prior = globalThis.abort;
		globalThis.abort = onAbort;
		tapTrace();
		started = deliver();
		return started;
	},
	flush() {
		return store ? deliver() : undefined;
	},
};

export default Object.freeze(Vittil);
