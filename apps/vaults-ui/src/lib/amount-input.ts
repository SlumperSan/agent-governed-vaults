/**
 * `@atlas/format`'s `parseUnits` drops every comma before parsing, so a decimal comma ("1,5")
 * reads as 15 and "1.000,5" reads as 1.0005. A comma is accepted here only as a thousands
 * separator in its exact position; anything else is refused with the parser's own message.
 */
const GROUPED = /^[1-9]\d{0,2}(,\d{3})+(\.\d*)?$/;

type Parsed = { readonly ok: true; readonly value: bigint } | { readonly ok: false; readonly error: string };

export function groupedCommasOnly<A extends unknown[]>(
  parse: (input: string, ...rest: A) => Parsed,
): (input: string, ...rest: A) => Parsed {
  return (input, ...rest) => {
    const s = input.trim().replace(/_/g, '');
    if (s.includes(',') && !GROUPED.test(s)) return { ok: false, error: 'Digits and one decimal point only.' };
    return parse(input, ...rest);
  };
}
