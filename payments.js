// Цены для покупки доступа из внутреннего баланса.
// Внешний платёжный провайдер пока намеренно не подключён.
const PRICES = {
  30: Math.round(Number(process.env.PRICE_30_RUB || 100) * 100),
  90: Math.round(Number(process.env.PRICE_90_RUB || 250) * 100),
};
if (!Number.isSafeInteger(PRICES[30]) || PRICES[30] <= 0 || !Number.isSafeInteger(PRICES[90]) || PRICES[90] <= 0) {
  throw new Error('PRICE_30_RUB and PRICE_90_RUB must be positive amounts.');
}
module.exports = { PRICES };
