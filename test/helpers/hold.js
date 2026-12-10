// Minimal in-memory replacement for the `hold-it` package used by the live
// GCL specs (hold-it depends on the vulnerable is_js package).
const store = new Map();

module.exports = {
  add(key, value) {
    store.set(key, value);
    return value;
  },
  set(key, value) {
    store.set(key, value);
    return value;
  },
  get(key) {
    return store.get(key);
  },
};
