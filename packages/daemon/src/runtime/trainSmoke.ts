// One full-batch gradient descent step for a linear neuron y = w * x.
const data = [-2, -1, 1, 2].map(x => ({ x, y: 2 * x }));
const mse = (weight: number) =>
  data.reduce((sum, { x, y }) => sum + (weight * x - y) ** 2, 0) / data.length;
const initialWeight = 0;
const gradient = data.reduce((sum, { x, y }) => sum + 2 * (initialWeight * x - y) * x, 0) / data.length;
const weight = initialWeight - 0.1 * gradient;

console.log(JSON.stringify({
  epochs: 1,
  lossBefore: mse(initialWeight),
  lossAfter: mse(weight),
}));
