import {
  parsePhoneNumberFromString,
} from "libphonenumber-js/max";

export const normalizePhoneNumber = (value) => {
  if (!value) return null;

  let input = String(value).trim();

  input = input.replace(/[\s()-]/g, "");

  const isProduction =
    process.env.NODE_ENV === "production";

  if (
    !["development", "production"].includes(
      process.env.NODE_ENV
    )
  ) {
    return null;
  }

  if (/^1\d{10}$/.test(input)) {
    input = `+${input}`;
  } else if (/^91\d{10}$/.test(input)) {
    input = `+${input}`;
  }

  const phone = parsePhoneNumberFromString(
    input,
    isProduction ? "US" : "IN"
  );

  if (!phone || !phone.isValid()) {
    return null;
  }

  if (isProduction && phone.country !== "US") {
    return null;
  }

  if (
    !isProduction &&
    !["US", "IN"].includes(phone.country)
  ) {
    return null;
  }

  return phone.number;
};