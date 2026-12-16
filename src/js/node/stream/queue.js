export default class FixedQueue {
    #items = [];
    #head = 0;
    get length() {
        return this.#items.length - this.#head;
    }
    isEmpty() {
        return this.#head === this.#items.length;
    }
    push(value) {
        this.#items.push(value);
    }
    shift() {
        if (this.isEmpty()) return;
        const value = this.#items[this.#head];
        this.#items[this.#head++] = undefined;
        if (this.#head === this.#items.length) {
            this.#items.length = 0;
            this.#head = 0;
        } else if (this.#head > 256 && this.#head * 2 > this.#items.length) {
            this.#items = this.#items.slice(this.#head);
            this.#head = 0;
        }
        return value;
    }
}
