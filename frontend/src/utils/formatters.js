import Decimal from "decimal.js";

/**
 * Safe Financial Formatters for Indian Banking & Multi-Currency Standards
 */

export function formatCurrency(amount, currency = null, options = {}) {
  const { includeDecimals = true, showSign = false } = options;

  if (
    (typeof amount !== "number" && typeof amount !== "string") ||
    amount === ""
  ) {
    return "—";
  }

  let num;
  try {
    num = new Decimal(amount);
  } catch {
    return "—";
  }
  if (!num.isFinite()) return "—";
  const isNegative = num.isNegative() && !num.isZero();
  const magnitude = num.abs();
  const useExponential = !magnitude.isZero() && Math.abs(magnitude.e) > 60;
  // Ordinary amounts keep at least two places and retain any source precision.
  const [integerPart, decimalPart = ""] = useExponential
    ? [magnitude.toExponential()]
    : magnitude.toFixed().split(".");

  let formattedInteger;
  if (useExponential) {
    formattedInteger = integerPart;
  } else if (currency === "INR") {
    let lastThree = integerPart.substring(integerPart.length - 3);
    const otherNumbers = integerPart.substring(0, integerPart.length - 3);
    if (otherNumbers !== "") {
      lastThree = "," + lastThree;
    }
    formattedInteger =
      otherNumbers.replace(/\B(?=(\d{2})+(?!\d))/g, ",") + lastThree;
  } else {
    formattedInteger = integerPart.replace(/\B(?=(\d{3})+(?!\d))/g, ",");
  }

  let symbol = "";
  if (currency === "INR") {
    symbol = "₹";
  } else if (
    currency &&
    typeof currency === "string" &&
    currency.trim() !== ""
  ) {
    symbol = `${currency.trim()} `;
  }

  let result = `${symbol}${formattedInteger}`;
  if (includeDecimals && !useExponential) {
    result += `.${decimalPart.padEnd(2, "0")}`;
  }

  if (isNegative) return `-${result}`;
  if (showSign && !num.isZero()) return `+${result}`;
  return result;
}

export function formatBalance(balance, currency = null) {
  if (balance === null || balance === undefined || balance === "") {
    return "—";
  }
  return formatCurrency(balance, currency);
}

export function formatCurrencyLabel(currency) {
  if (!currency || typeof currency !== "string" || currency.trim() === "") {
    return "Currency unavailable";
  }
  return currency.trim();
}

export function formatDate(dateString) {
  if (!dateString) return "—";

  if (typeof dateString === "string" && /^\d{4}-\d{2}-\d{2}/.test(dateString)) {
    const [year, month, day] = dateString
      .substring(0, 10)
      .split("-")
      .map(Number);
    const months = [
      "Jan",
      "Feb",
      "Mar",
      "Apr",
      "May",
      "Jun",
      "Jul",
      "Aug",
      "Sep",
      "Oct",
      "Nov",
      "Dec",
    ];
    return `${String(day).padStart(2, "0")} ${months[month - 1]} ${year}`;
  }

  const date = new Date(dateString);
  if (isNaN(date.getTime())) return String(dateString);
  return date.toLocaleDateString("en-IN", {
    day: "2-digit",
    month: "short",
    year: "numeric",
  });
}
