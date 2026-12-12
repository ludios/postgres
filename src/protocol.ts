/**
 * Writes the messages of the protocol into a buffer, which take() hands over. Each method that
 * writes returns the Writer, so that the calls chain.
 */
export class Writer {
	/** How many bytes a new buffer has */
	readonly #size: number;
	#b: Buffer<ArrayBuffer>;
	/** How many bytes of `#b` are written, which is where the next byte goes */
	#i = 0;
	/** Where the message that is being written starts in `#b` */
	#at = 0;

	/** @param size - how many bytes the buffer starts with, and a buffer that replaces it in take() */
	constructor(size = 16384) {
		this.#size = size;
		this.#b = Buffer.allocUnsafe(size);
	}

	/** How many bytes are written and not taken */
	get length() {
		return this.#i;
	}

	/** Makes room for `n` more bytes, in a larger buffer if `#b` is too small. */
	#fit(n: number) {
		if (this.#b.length - this.#i >= n) {
			return;
		}

		const prev = this.#b;
		this.#b = Buffer.allocUnsafe(Math.max(this.#size, prev.length * 2, this.#i + n));
		prev.copy(this.#b, 0, 0, this.#i);
	}

	/**
	 * Starts a message, and leaves room for its length, which end() writes.
	 * @param x - the message's type byte
	 */
	type(x: number) {
		this.#fit(5);
		this.#at = this.#i;
		this.#b[this.#i] = x;
		this.#i += 5;
		return this;
	}

	/**
	 * Starts a message without a type byte (a startup, an SSL or a cancel request), and leaves room
	 * for its length, which end_untyped() writes.
	 */
	untyped() {
		this.#fit(4);
		this.#at = this.#i;
		this.#i += 4;
		return this;
	}

	/** Ends the message that type() started: writes its length. */
	end() {
		this.#b.writeInt32BE(this.#i - this.#at - 1, this.#at + 1);
		return this;
	}

	/** Ends the message that untyped() started: writes its length. */
	end_untyped() {
		this.#b.writeInt32BE(this.#i - this.#at, this.#at);
		return this;
	}

	/** Writes `x` in UTF-8, and a zero byte after it. */
	str(x: string) {
		this.#fit(x.length * 3 + 1);
		this.#i += this.#b.write(x, this.#i);
		this.#b[this.#i++] = 0;
		return this;
	}

	/** Writes `x` (a string in UTF-8) with nothing before or after it. */
	bytes(x: string | Uint8Array) {
		if (typeof x === "string") {
			this.#fit(x.length * 3);
			this.#i += this.#b.write(x, this.#i);
		} else {
			this.#fit(x.length);
			this.#b.set(x, this.#i);
			this.#i += x.length;
		}
		return this;
	}

	u8(x: number) {
		this.#fit(1);
		this.#b[this.#i++] = x;
		return this;
	}

	i16(x: number) {
		this.#fit(2);
		this.#b.writeInt16BE(x, this.#i);
		this.#i += 2;
		return this;
	}

	u16(x: number) {
		this.#fit(2);
		this.#b.writeUInt16BE(x, this.#i);
		this.#i += 2;
		return this;
	}

	i32(x: number) {
		this.#fit(4);
		this.#b.writeInt32BE(x, this.#i);
		this.#i += 4;
		return this;
	}

	/**
	 * Writes a parameter: the length of `x` in bytes and then `x`, or the length -1 alone for null
	 * and undefined.
	 */
	value(x: Value) {
		if (x === null || x === undefined) {
			return this.i32(-1);
		}
		const n = this.#i;
		this.#i += 4;
		this.bytes(x);
		this.#b.writeInt32BE(this.#i - n - 4, n);
		return this;
	}

	/**
	 * Drops what was written after the first `n` bytes.
	 * @param n - what `length` was at some time since the last take()
	 */
	truncate(n: number) {
		this.#i = n;
		return this;
	}

	/**
	 * @returns the bytes written since the last take(), which the caller may keep: a copy, if they
	 *   are fewer than 4096; otherwise the buffer itself, which the Writer replaces with a new one
	 */
	take() {
		const out =
			this.#i < 4096 ? Buffer.from(this.#b.subarray(0, this.#i)) : this.#b.subarray(0, this.#i);
		if (this.#i >= 4096) {
			this.#b = Buffer.allocUnsafe(this.#size);
		}
		this.#i = this.#at = 0;
		return out;
	}
}

/** A parameter's value as sent: text, bytes, or null */
export type Value = string | Uint8Array | null | undefined;

const scratch = new Writer(1024);

const S = 83,
	H = 72,
	X = 88,
	c = 99,
	Q = 81,
	p = 112,
	d = 100,
	f = 102,
	D = 68,
	C = 67,
	E = 69,
	P = 80,
	B = 66;

export const sync = (w: Writer) => w.type(S).end();
export const flush = (w: Writer) => w.type(H).end();
export const terminate = (w: Writer) => w.type(X).end();
export const copy_done = (w: Writer) => w.type(c).end();
export const ssl_request = (w: Writer) => w.untyped().i32(80877103).end_untyped();
export const query = (w: Writer, text: string) => w.type(Q).str(text).end();
export const password = (w: Writer, x: string) => w.type(p).str(x).end();
export const sasl_response = (w: Writer, x: string | Uint8Array) => w.type(p).bytes(x).end();
export const copy_data = (w: Writer, x: string | Uint8Array) => w.type(d).bytes(x).end();
export const copy_fail = (w: Writer, x: string) => w.type(f).str(x).end();
export const describe = (w: Writer, kind: string, name: string) =>
	w.type(D).u8(kind.charCodeAt(0)).str(name).end();
export const close = (w: Writer, kind: string, name: string) =>
	w.type(C).u8(kind.charCodeAt(0)).str(name).end();
export const execute = (w: Writer, portal: string, rows = 0) =>
	w.type(E).str(portal).i32(rows).end();
export const cancel = (w: Writer, pid: number, secret: number) =>
	w.untyped().i32(80877102).i32(pid).i32(secret).end_untyped();

export const Sync = one(sync);
export const Flush = one(flush);
export const Terminate = one(terminate);
export const CopyDone = one(copy_done);
export const SSLRequest = one(ssl_request);
export const Query = one(query);
export const Password = one(password);
export const SASLResponse = one(sasl_response);
export const CopyData = one(copy_data);
export const CopyFail = one(copy_fail);
export const Describe = one(describe);
export const Close = one(close);
export const Execute = one(execute);
export const Cancel = one(cancel);
export const Startup = one(startup);
export const SASL = one(sasl);
export const Parse = one(parse);
export const Bind = one(bind);
export const Run = one(run);

/** @returns a function that writes `fn`'s message with the arguments it is given, and takes it as a Buffer */
function one<A extends unknown[]>(fn: (w: Writer, ...xs: A) => unknown) {
	return (...xs: A) => {
		try {
			fn(scratch, ...xs);
		} catch (thrown) {
			scratch.truncate(0);
			throw thrown;
		}
		return scratch.take();
	};
}

export function startup(
	w: Writer,
	parameters: Record<string, string | number | boolean | undefined>,
) {
	w.untyped().i32(196608);
	for (const k in parameters) {
		if (parameters[k]) {
			w.str(unbroken(k, k)).str(unbroken(k, "" + parameters[k]));
		}
	}

	return w.u8(0).end_untyped();
}

function unbroken(k: string, x: string) {
	if (x.indexOf("\0") !== -1) {
		throw Object.assign(new Error("The connection parameter " + k + " contains a NUL character"), {
			code: "NUL_CHARACTER",
		});
	}

	return x;
}

export function sasl(w: Writer, mechanism: string, initial: string | Uint8Array) {
	return w.type(p).str(mechanism).i32(Buffer.byteLength(initial)).bytes(initial).end();
}

export function parse(w: Writer, name: string, text: string, oids: number[] = []) {
	w.type(P).str(name).str(text).u16(oids.length);
	for (let j = 0; j < oids.length; j++) {
		w.i32(oids[j] | 0);
	}

	return w.end();
}

export function bind(
	w: Writer,
	portal: string,
	name: string,
	values: Value[] = [],
	formats: number[] = [],
	result_formats: number[] = [],
) {
	w.type(B).str(portal).str(name).i16(formats.length);
	for (let j = 0; j < formats.length; j++) {
		w.i16(formats[j]);
	}

	w.u16(values.length);
	for (let j = 0; j < values.length; j++) {
		w.value(values[j]);
	}

	w.i16(result_formats.length);
	for (let j = 0; j < result_formats.length; j++) {
		w.i16(result_formats[j]);
	}

	return w.end();
}

export function run(
	w: Writer,
	portal: string,
	name: string,
	values: Value[],
	rows: number,
	flushing: boolean,
	result_formats: number[] | null = null,
) {
	bind(w, portal, name, values, [], result_formats || []);
	execute(w, portal, rows);
	return flushing ? flush(w) : sync(w);
}

const largest = 0x40000000;

/** Splits what the socket reads into the server's messages */
export class Frames {
	readonly #onframe: (type: number, x: Buffer, start: number, end: number) => void;
	readonly #shared: boolean;
	readonly #onerror: ((error: Error) => void) | null;
	/** The chunks pushed that are not read yet */
	readonly #chunks: Buffer[] = [];
	/** The buffers that the Frames allocated itself, which the socket therefore doesn't reuse */
	readonly #owned = new WeakSet();
	/** The chunk that is being read, from `#at` on; null before the first */
	#data: Buffer | null = null;
	/** Whether own() asked for a copy of every chunk that the socket reuses */
	#owning = false;
	#at = 0;
	/**
	 * The message that spans chunks and is being put together, or (5 bytes long) its header; else
	 * null
	 */
	#part: Buffer | null = null;
	/** How many bytes of `#part` are filled */
	#filled = 0;
	#paused = false;
	/** Whether #pump() is running, which `onframe` may call again through push() or resume() */
	#running = false;
	/** Whether a message had an invalid length, after which nothing more is read */
	#broken = false;

	/**
	 * @param onframe - called with each message: its type byte, and the buffer with the start and end of
	 *   the message in it
	 * @param shared - whether the buffers pushed are reused by the socket, so that a message kept past
	 *   the call of `onframe` (while paused, or when own() says so) must be copied
	 * @param onerror - called with the error of a message whose length is invalid
	 */
	constructor(
		onframe: (type: number, x: Buffer, start: number, end: number) => void,
		shared = false,
		onerror: ((error: Error) => void) | null = null,
	) {
		this.#onframe = onframe;
		this.#shared = shared;
		this.#onerror = onerror;
	}

	/**
	 * Takes a chunk that the socket read, and hands over every message that is whole by now, unless
	 * the Frames is paused.
	 */
	push(x: Buffer) {
		if (this.#broken) {
			return;
		}

		this.#chunks.push(this.#shared && (this.#paused || this.#owning) ? this.#copy(x) : x);
		this.#pump();
	}

	get paused() {
		return this.#paused;
	}

	/**
	 * @param x - a buffer that `onframe` was called with
	 * @returns whether the socket does not reuse `x`, so that a message in it may be kept as it is
	 */
	owns(x: Buffer) {
		return !this.#shared || this.#owned.has(x);
	}

	/**
	 * @param x - whether to copy, from now on, each chunk that the socket reuses, so that the
	 *   messages handed over may be kept as they are; true also copies the chunks that wait unread
	 */
	own(x: boolean) {
		this.#owning = x;
		if (x) {
			this.#settle();
		}
	}

	/** Stops handing over messages until resume(); the chunks pushed meanwhile wait. */
	pause() {
		this.#paused = true;
		this.#settle();
	}

	/** Hands over the messages that waited, before it returns, and those that come after. */
	resume() {
		this.#paused = false;
		this.#pump();
	}

	/** @returns a copy of `x`, which the Frames owns */
	#copy(x: Buffer) {
		const copy = Buffer.from(x);
		this.#owned.add(copy);
		return copy;
	}

	/** Copies what waits unread and is the socket's to reuse: the rest of `#data`, and `#chunks`. */
	#settle() {
		if (!this.#shared) {
			return;
		}

		if (this.#data && this.#at < this.#data.length && !this.#owned.has(this.#data)) {
			this.#data = this.#copy(this.#data.subarray(this.#at));
			this.#at = 0;
		}
		for (let i = 0; i < this.#chunks.length; i++) {
			if (!this.#owned.has(this.#chunks[i])) {
				this.#chunks[i] = this.#copy(this.#chunks[i]);
			}
		}
	}

	/** Hands over messages until none is whole, or the Frames is paused or broken. */
	#pump() {
		if (this.#running) {
			return;
		}

		this.#running = true;
		try {
			while (true) {
				// onframe() may pause, and a bad length breaks
				if (this.#broken || this.#paused) {
					break;
				}
				const chunk =
					this.#data !== null && this.#at < this.#data.length ? this.#data : this.#next();
				if (chunk === null) {
					break;
				}
				if (this.#part !== null) {
					this.#fill(chunk, this.#part);
				} else {
					this.#frame(chunk);
				}
			}
		} finally {
			this.#running = false;
		}
	}

	/**
	 * @param length - the length that a message's header gives
	 * @returns whether the length is invalid. If it is, the Frames is broken from now on: it drops
	 *   what it holds, and calls `onerror`.
	 */
	#invalid(length: number) {
		if (length >= 4 && length <= largest) {
			return false;
		}

		this.#broken = true;
		this.#chunks.length = 0;
		this.#data = this.#part = null;
		this.#at = this.#filled = 0;
		const failure = Object.assign(
			new Error("The server sent a message with an invalid length (" + length + ")"),
			{ code: "PROTOCOL_ERROR" },
		);
		if (this.#onerror) {
			this.#onerror(failure);
		}
		return true;
	}

	/** @returns the next chunk, which becomes `#data`, read from its start; or null if none waits */
	#next() {
		this.#data = this.#chunks.shift() ?? null;
		this.#at = 0;
		return this.#data;
	}

	/**
	 * Reads the frame at `#at` of `chunk` (the current `#data`), if the chunk holds it whole; else
	 * starts a partial frame with the rest of the chunk.
	 */
	#frame(chunk: Buffer) {
		const left = chunk.length - this.#at;
		if (left < 5) {
			return this.#start(chunk, 5);
		}

		const length = chunk.readInt32BE(this.#at + 1);
		if (this.#invalid(length)) {
			return;
		}

		const end = this.#at + 1 + length;
		if (end > chunk.length) {
			return this.#start(chunk, end - this.#at);
		}

		const begin = this.#at;
		this.#at = end;
		this.#onframe(chunk[begin], chunk, begin, end);
	}

	/** Starts a partial frame of `length` bytes with the rest of `chunk` */
	#start(chunk: Buffer, length: number) {
		const x = Buffer.allocUnsafe(length);
		this.#part = x;
		if (this.#shared) {
			this.#owned.add(x);
		}
		this.#filled = chunk.copy(x, 0, this.#at);
		this.#at = chunk.length;
	}

	/**
	 * Fills partial frame `x` (the current `#part`) from `chunk` (the current `#data`), and reads the
	 * frame once it is whole. A partial frame of 5 bytes is a header, which gives the frame's length.
	 */
	#fill(chunk: Buffer, x: Buffer) {
		const n = chunk.copy(x, this.#filled, this.#at, this.#at + x.length - this.#filled);
		this.#filled += n;
		this.#at += n;
		if (this.#filled < x.length) {
			return;
		}

		if (x.length === 5) {
			const length = x.readInt32BE(1);
			if (this.#invalid(length)) {
				return;
			}

			const whole = Buffer.allocUnsafe(1 + length);
			this.#part = whole;
			if (this.#shared) {
				this.#owned.add(whole);
			}
			this.#filled = x.copy(whole);
			if (this.#filled === whole.length) {
				this.#done(whole);
			}
			return;
		}
		this.#done(x);
	}

	/** Reads whole frame `x`, the current `#part` */
	#done(x: Buffer) {
		this.#part = null;
		this.#onframe(x[0], x, 0, x.length);
	}
}

const error_fields: Record<number, string> = {
	83: "severity_local",
	86: "severity",
	67: "code",
	77: "message",
	68: "detail",
	72: "hint",
	80: "position",
	112: "internal_position",
	113: "internal_query",
	87: "where",
	115: "schema_name",
	116: "table_name",
	99: "column_name",
	100: "data_type_name",
	110: "constraint_name",
	70: "file",
	76: "line",
	82: "routine",
};

export function error(x: Buffer, start: number, end: number) {
	const fields: Record<string, string> = {};
	for (let i = start + 5; i < end - 1;) {
		const zero = x.indexOf(0, i + 1);
		fields[error_fields[x[i]] || String.fromCharCode(x[i])] = x.toString("utf8", i + 1, zero);
		i = zero + 1;
	}
	// The V field (the severity, not localized) is optional: PostgreSQL sends it since 9.6, and a
	// pooler that makes its own errors may send only S
	if (fields.severity === undefined && fields.severity_local !== undefined) {
		fields.severity = fields.severity_local;
	}
	return fields;
}

/** A Buffer with Node's undocumented utf8Slice(), which skips the argument checks of toString() */
type Sliceable = Buffer & { utf8Slice(start: number, end: number): string };

export const text: (x: Buffer, start: number, end: number) => string =
	typeof (Buffer.prototype as Partial<Sliceable>).utf8Slice === "function"
		? (x, start, end) => (x as Sliceable).utf8Slice(start, end)
		: (x, start, end) => x.toString("utf8", start, end);

const u32 = (x: Buffer, i: number) =>
		((x[i] << 24) | (x[i + 1] << 16) | (x[i + 2] << 8) | x[i + 3]) >>> 0,
	u16 = (x: Buffer, i: number) => (x[i] << 8) | x[i + 1],
	field = (name: string, table: number, number: number, type: number): Column => ({
		name,
		table,
		number,
		type,
	});

/** A column of a RowDescription. The connection adds `parser` and `decode` to the columns it makes. */
export type Column = {
	name: string;
	/** The oid of the table that the column is from, or 0 */
	table: number;
	/** The column's number in that table, or 0 */
	number: number;
	/** The oid of the column's type */
	type: number;
	/** Parses a value of the column from its text; null for a column read as text */
	parser?: ((x: string) => unknown) | null;
	/** Decodes a value of the column from its binary form, for a column fetched in binary; else null */
	decode?: ((x: Buffer, start: number, end: number) => unknown) | null;
};

export function row_description(x: Buffer, start: number, end: number, make = field) {
	const columns = new Array((x[start + 5] << 8) | x[start + 6]);
	for (let i = start + 7, j = 0; j < columns.length; j++) {
		let zero = i;
		while (x[zero] !== 0) {
			zero++;
		}
		columns[j] = make(text(x, i, zero), u32(x, zero + 1), u16(x, zero + 5), u32(x, zero + 7));
		i = zero + 19;
	}
	return columns;
}

export function parameter_description(x: Buffer, start: number) {
	const oids = new Array(x.readUInt16BE(start + 5));
	for (let j = 0; j < oids.length; j++) {
		oids[j] = x.readUInt32BE(start + 7 + j * 4);
	}

	return oids;
}

export function command_complete(x: Buffer, start: number, end: number) {
	const first = start + 5;

	let e = end - 1,
		count = null;

	while (true) {
		let s = e - 1;
		while (s >= first && x[s] >= 48 && x[s] <= 57) {
			s--;
		}
		if (s === e - 1 || s < first || x[s] !== 32) {
			break;
		}
		if (count === null) {
			count = +text(x, s + 1, e);
		}
		e = s;
	}

	return { command: text(x, first, e), count };
}

export function ready_for_query(x: Buffer, start: number) {
	return String.fromCharCode(x[start + 5]);
}

export function notification(x: Buffer, start: number) {
	const zero = x.indexOf(0, start + 9);
	return {
		pid: x.readInt32BE(start + 5),
		channel: x.toString("utf8", start + 9, zero),
		payload: x.toString("utf8", zero + 1, x.indexOf(0, zero + 1)),
	};
}

export function parameter_status(x: Buffer, start: number) {
	const zero = x.indexOf(0, start + 5);
	return [
		x.toString("utf8", start + 5, zero),
		x.toString("utf8", zero + 1, x.indexOf(0, zero + 1)),
	];
}

/** The backend's process id and the secret key of its cancel requests, from BackendKeyData */
export type Backend = { pid: number; secret: number };

export function backend_key_data(x: Buffer, start: number): Backend {
	return { pid: x.readInt32BE(start + 5), secret: x.readInt32BE(start + 9) };
}
