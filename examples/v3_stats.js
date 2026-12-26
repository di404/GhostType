const cache = new Map();
let hits = 0;

function fib(n) {
  if (n <= 1) {
    return n;
  }
  if (cache.has(n)) {
    hits++;
    return cache.get(n);
  }
  const result = fib(n - 1) + fib(n - 2);
  cache.set(n, result);
  return result;
}

console.log('fib(40) =', fib(40));
console.log('cache hits =', hits);
