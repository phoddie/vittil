/*
 * A native crash, end to end. Boot 1 logs two lines and crashes in C. Boot 2
 * finds the component's crash summary and sends it over Moddable's own fetch
 * and TLS to app.vittil.io (401 for this made-up key); the body is traced so
 * the summary can be decoded locally against the build's ELF.
 *
 *   mcconfig -m -i -p esp32/esp32s3 ssid=... password=...
 */

import Timer from "timer";
import { fetch, Headers } from "fetch";
import Vittil from "vittil";

function crash(address) @ "xs_test_crash";

let sent = false;

async function send(url, headers, body) {
	sent = true;
	const response = await fetch(url, { method: "POST", headers: new Headers(Object.entries(headers)), body });
	trace(`native test: ${response.status} ${(await response.text()).slice(0, 120)}\n`);
	trace(`native test body: ${body}\n`);
	return response.status;
}

export default async function main() {
	await Vittil.start({ key: "ecr_test_not_a_key", version: "native-test", send });
	if (sent) {
		trace("native test: done\n");
		return;
	}
	trace("native test: sensor driver about to run\n");
	trace("native test: reading register block\n");
	Timer.set(() => crash(0), 100);
}
