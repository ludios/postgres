import type { Backend, Column } from "./protocol.ts";

/** The statement of a Result, as .statement gives it: see README's "### .statement" */
export type Described = { name: string; string: string; types: number[]; columns: Column[] };

export default class Result extends Array {
	#count: number | null = null;
	#state: Backend | null = null;
	#command: string | null = null;
	#columns: Column[] | null = null;
	/** The statement that the result is of, once the server has completed it */
	#statement: Described | null = null;

	get count() {
		return this.#count;
	}
	set count(x: number | null) {
		this.#count = x;
	}
	get state() {
		return this.#state;
	}
	set state(x: Backend | null) {
		this.#state = x;
	}
	get command() {
		return this.#command;
	}
	set command(x: string | null) {
		this.#command = x;
	}
	get columns() {
		return this.#columns;
	}
	set columns(x: Column[] | null) {
		this.#columns = x;
	}
	get statement() {
		return this.#statement;
	}
	set statement(x: Described | null) {
		this.#statement = x;
	}

	static get [Symbol.species]() {
		return Array;
	}
}
