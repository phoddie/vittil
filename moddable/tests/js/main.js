/*
 * JavaScript failures, end to end. Each boot with nothing waiting fails with
 * the next kind (exception, rejection, memory full), each from a few calls
 * deep in a small sensor loop with its trace() lines before it; the boot
 * after sends the record over Moddable's own fetch and TLS. Stops after five
 * turns: memory full once, the other two twice, rarer as on a real device. A rejection carries the error's stack, made where it was
 * thrown, but no variables: XS reports it at its next garbage collection,
 * while the loop runs on, and by then its frames are gone.
 *
 *   mcconfig -m -i -p esp32/esp32s3 ssid=... password=... [vittilServer=... vittilKey=...]
 *
 * vittilServer and vittilKey point the reports at another service (a local
 * one); unset, they go to app.vittil.io with a made-up key (401).
 */

import KV from "embedded:storage/key-value";
import Timer from "timer";
import config from "mc/config";
import { fetch, Headers } from "fetch";
import Vittil from "vittil";

const KINDS = ["exception", "rejection", "exception", "rejection", "memory"];
const turns = KV.open({ path: "test", format: "uint8" });

async function send(url, headers, body) {
	const response = await fetch(url, { method: "POST", headers: new Headers(Object.entries(headers)), body });
	return response.status;
}

function log(line) {
	trace(line + "\n");
}

/* -- the sensor loop the failures come from ------------------------------------------------- */

const SENSORS = [
	{ name: "temp", unit: "C", payload: "{\"t\":22.4}" },
	{ name: "humidity", unit: "%", payload: "{\"t\":41}" },
	{ name: "pressure", unit: "hPa", payload: "{\"t\":" },		// cut off mid-read
];

function parseReading(raw, sensor) {
	const reading = JSON.parse(raw);
	return { sensor: sensor.name, value: reading.t, unit: sensor.unit };
}

function readSensor(sensor, attempt) {
	const raw = sensor.payload;
	log(`sensor ${sensor.name}: read ${raw.length} bytes, attempt ${attempt}`);
	const reading = parseReading(raw, sensor);
	log(`sensor ${reading.sensor}: ${reading.value} ${reading.unit}`);
	return reading;
}

function readSensors(cycle, limit) {
	const readings = [];
	for (let index = 0; index < limit; index++)
		readings.push(readSensor(SENSORS[index], 1));
	return readings;
}

/* The uplink's units: humidity's "%" was never added. */
const UPLINK_UNITS = {
	"C": { code: 1, scale: 10 },
	"hPa": { code: 3, scale: 1 },
};

function scaled(reading) {
	const unit = UPLINK_UNITS[reading.unit];
	return Math.round(reading.value * unit.scale);	// "%": TypeError
}

function encodeReading(reading, index) {
	return { i: index, s: reading.sensor, v: scaled(reading) };
}

function encodeBatch(cycle, readings) {
	const batch = { cycle, readings: [] };
	for (let index = 0; index < readings.length; index++) {
		log(`upload: encode ${readings[index].sensor}`);
		batch.readings.push(encodeReading(readings[index], index));
	}
	return JSON.stringify(batch);
}

async function postReadings(body) {
	await new Promise((resolve) => Timer.set(resolve, 50));
	return { status: 200 };
}

/* The body is built before the first await, so the error is made with the
 * whole chain still on the stack; being async, it surfaces as a rejection
 * that no one awaits. */
async function uploadReadings(cycle, readings) {
	log(`upload: ${readings.length} readings, cycle ${cycle}`);
	const body = encodeBatch(cycle, readings);
	const response = await postReadings(body);
	log(`upload: status ${response.status}`);
}

function keepHistory(history, cycle) {
	const block = new ArrayBuffer(512);
	history.push(block);
	if ((history.length % 64) === 0)
		log(`history: ${history.length} blocks at cycle ${cycle}`);
}

function fillHistory(history, cycle) {
	for (;;)
		keepHistory(history, cycle);		// never trimmed
}

function runCycle(kind, cycle) {
	if (kind === "exception") {
		log(`cycle ${cycle}: reading sensors`);
		readSensors(cycle, SENSORS.length);		// pressure's payload is cut off
	}
	else if (kind === "rejection") {
		log(`cycle ${cycle}: reading and uploading`);
		uploadReadings(cycle, readSensors(cycle, 2));	// not awaited, no catch
	}
	else {
		log(`cycle ${cycle}: keeping history`);
		const history = [];
		fillHistory(history, cycle);
	}
}

export default async function main() {
	const turn = turns.read("turn") ?? 0;
	await Vittil.start({ key: config.vittilKey ?? "ecr_test_not_a_key", server: config.vittilServer, version: "1.0.0", send });
	if (turn >= KINDS.length) {
		turns.write("turn", 0);
		trace("js test: done\n");
		return;
	}
	turns.write("turn", turn + 1);
	let cycle = 0;
	Timer.repeat(function tick() {
		cycle++;
		if (cycle < 3)
			log(`cycle ${cycle}: idle, heap ok`);
		else
			runCycle(KINDS[turn], cycle);
	}, 100);
}
