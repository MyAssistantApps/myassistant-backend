/**
 * A Map that keeps at most `max` entries, dropping the least recently SET
 * one first. For in-process caches keyed by something users control
 * (places, coordinates), which otherwise grow for the life of the process.
 */
class BoundedMap extends Map {
  constructor(max = 5000) {
    super();
    this.max = max;
  }

  set(key, value) {
    if (this.has(key)) this.delete(key);
    super.set(key, value);
    while (this.size > this.max) this.delete(this.keys().next().value);
    return this;
  }
}

module.exports = { BoundedMap };
