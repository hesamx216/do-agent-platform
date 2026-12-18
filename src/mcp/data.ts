/** Fake accounting data. Contact details are deliberately PII-shaped so the redaction path is exercised end to end. */

export interface Customer {
  id: string;
  name: string;
  email: string;
  phone: string;
}

export interface Invoice {
  id: string;
  customerId: string;
  amount: number;
  currency: "DKK" | "EUR";
  issued: string;
  due: string;
  status: "paid" | "open" | "overdue";
  payToIban: string;
}

export const CUSTOMERS: readonly Customer[] = [
  { id: "C-001", name: "Nordlys ApS", email: "bogholderi@nordlys.dk", phone: "+45 32 14 55 01" },
  { id: "C-002", name: "Fjord Logistics A/S", email: "ap@fjordlogistics.dk", phone: "+45 70 20 30 40" },
  { id: "C-003", name: "Hygge Coffee IVS", email: "anna.jensen@hyggecoffee.dk", phone: "+45 22 33 44 55" },
];

const IBAN = "DK50 0040 0440 1162 43";

export const INVOICES: readonly Invoice[] = [
  { id: "INV-1001", customerId: "C-001", amount: 12500, currency: "DKK", issued: "2026-10-01", due: "2026-10-31", status: "paid", payToIban: IBAN },
  { id: "INV-1002", customerId: "C-002", amount: 48200, currency: "DKK", issued: "2026-10-15", due: "2026-11-14", status: "overdue", payToIban: IBAN },
  { id: "INV-1003", customerId: "C-003", amount: 3150, currency: "DKK", issued: "2026-11-20", due: "2026-12-20", status: "open", payToIban: IBAN },
  { id: "INV-1004", customerId: "C-003", amount: 990, currency: "EUR", issued: "2026-09-01", due: "2026-10-01", status: "overdue", payToIban: IBAN },
];

/** Reminders "sent" by the demo server (in-memory; resets with the isolate). */
export const OUTBOX: { invoiceId: string; to: string; sentBy: string; onBehalfOf: string; at: string }[] = [];
