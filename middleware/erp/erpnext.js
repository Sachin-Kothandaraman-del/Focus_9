/**
 * ERPNext adapter — LIVE (standard ERPNext REST API, token auth).
 * Prerequisites on your ERPNext site:
 *   - API key/secret for an API user (Settings → My Settings → API Access)
 *   - Items with the same item_code values as this app's item master
 *   - Customers with the same names as the customer master
 * .env: ERP_PROVIDER=erpnext, ERPNEXT_URL, ERPNEXT_API_KEY, ERPNEXT_API_SECRET
 * ERP documents are also mirrored into the app database so the apps can
 * display them without extra ERPNext round-trips.
 *
 * Duplicate prevention: every document carries the app's own reference
 * (po_no, or remarks for Stock Entries). Before creating a document the
 * adapter looks for a live (non-cancelled) one with that reference and reuses
 * it, so a retry after a timeout — or after the ERP call succeeded but a later
 * step failed — never creates a second document.
 */
const store = require("../store");

function headers() {
  return {
    "Content-Type": "application/json",
    Authorization: `token ${process.env.ERPNEXT_API_KEY}:${process.env.ERPNEXT_API_SECRET}`
  };
}
async function call(method, resource, body) {
  const url = `${process.env.ERPNEXT_URL}/api/resource/${encodeURIComponent(resource)}`;
  const res = await fetch(url, { method, headers: headers(), body: body ? JSON.stringify(body) : undefined });
  if (!res.ok) throw new Error(`ERPNext ${method} ${resource} → HTTP ${res.status}: ${(await res.text()).slice(0, 300)}`);
  return (await res.json()).data;
}

/** Name of a live (draft or submitted) document matching the filters, or null. */
async function findExisting(doctype, filters) {
  const q = new URLSearchParams({
    filters: JSON.stringify([...filters, ["docstatus", "<", 2]]),
    fields: JSON.stringify(["name"]),
    limit_page_length: "1"
  });
  const res = await fetch(`${process.env.ERPNEXT_URL}/api/resource/${encodeURIComponent(doctype)}?${q}`, { headers: headers() });
  if (!res.ok) throw new Error(`ERPNext lookup ${doctype} → HTTP ${res.status}: ${(await res.text()).slice(0, 300)}`);
  const rows = (await res.json()).data || [];
  return rows.length ? rows[0].name : null;
}

/** Create the document unless one with the same app reference already exists. */
async function createOnce(doctype, filters, body) {
  const existing = await findExisting(doctype, filters);
  if (existing) {
    await log(`ERPNext: ${doctype} ${existing} already exists for this reference — reused, not created again`);
    return { name: existing };
  }
  return call("POST", doctype, body);
}

/** Logging must never make a successful ERP call look failed (that would trigger a retry). */
async function log(msg) {
  try { await store.erpLog(msg); } catch (_) { /* ignore */ }
}

async function createSalesOrder(order) {
  const lines = order.lines.filter(l => (l.approvedQty ?? l.qty) > 0);
  const dated = lines.map(l => l.deliveryDate).filter(Boolean).sort();
  const data = await createOnce("Sales Order",
    [["po_no", "=", order.ref], ["customer", "=", order.customerName]],
    {
      customer: order.customerName,
      po_no: order.ref,
      delivery_date: dated[0] || new Date(Date.now() + 3 * 864e5).toISOString().slice(0, 10),
      items: lines.map(l => ({
        item_code: l.code, qty: l.approvedQty ?? l.qty, rate: l.price, uom: l.uom,
        delivery_date: l.deliveryDate || undefined,
        description: l.remark || undefined
      }))
    });
  await store.addErpDoc("so", {
    ref: data.name, at: new Date().toISOString(), order: order.ref, emp: order.emp, empName: order.empName,
    customer: order.customer, customerName: order.customerName, contract: order.contract,
    lines: lines.map(l => ({ ...l, qty: l.approvedQty ?? l.qty })), total: order.total, status: "Open"
  });
  await log(`ERPNext: Sales Order ${data.name} created for app order ${order.ref}`);
  return { soRef: data.name };
}

async function updateSalesOrderPlanning(order) {
  const dated = order.lines.map(l => l.deliveryDate).filter(Boolean).sort();
  if (dated.length) {
    const url = `${process.env.ERPNEXT_URL}/api/resource/Sales%20Order/${encodeURIComponent(order.so)}`;
    const res = await fetch(url, {
      method: "PUT", headers: headers(), body: JSON.stringify({ delivery_date: dated[0] })
    });
    if (!res.ok) throw new Error(`ERPNext update Sales Order ${order.so} → HTTP ${res.status}`);
  }
  await store.updateErpDoc("so", order.so, {
    lines: order.lines.filter(l => (l.approvedQty ?? l.qty) > 0)
      .map(l => ({ ...l, qty: l.approvedQty ?? l.qty }))
  });
  await log(`ERPNext: delivery planning updated for ${order.so}`);
  return { ok: true };
}

async function cancelSalesOrder(soRef) {
  const res = await fetch(`${process.env.ERPNEXT_URL}/api/method/frappe.client.cancel`, {
    method: "POST", headers: headers(),
    body: JSON.stringify({ doctype: "Sales Order", name: soRef })
  });
  if (!res.ok) throw new Error(`ERPNext cancel ${soRef} → HTTP ${res.status}`);
  await store.updateErpDoc("so", soRef, { status: "Cancelled" });
  await log(`ERPNext: Sales Order ${soRef} cancelled`);
  return { ok: true };
}

async function createDeliveryNote(order, delivery) {
  // delivery.ref is the app's own DO number at this point (unique per delivery).
  const data = await createOnce("Delivery Note",
    [["po_no", "=", delivery.ref], ["is_return", "=", 0]],
    {
      customer: order.customerName,
      po_no: delivery.ref,
      items: delivery.lines.map(l => ({
        item_code: l.code, qty: l.qty, rate: l.price, uom: l.uom,
        against_sales_order: order.so
      }))
    });
  await store.addErpDoc("dn", {
    ref: data.name, at: delivery.at, order: order.ref, so: order.so,
    emp: order.emp, empName: order.empName, customer: order.customer, customerName: order.customerName,
    lines: delivery.lines.map(l => ({ ...l })), total: delivery.total, invoiced: false
  });
  await log(`ERPNext: Delivery Note ${data.name} created against SO ${order.so}`);
  return { dnRef: data.name };
}

async function createStockTransfer(stv) {
  // Maps to an ERPNext "Stock Entry" (Material Transfer) between warehouses.
  // Requires warehouses named after the app's store codes; adjust to your site.
  const remarks = `PROSAFE ${stv.ref}`;
  try {
    const data = await createOnce("Stock Entry", [["remarks", "=", remarks]], {
      stock_entry_type: "Material Transfer",
      remarks,
      items: stv.lines.map(l => ({
        item_code: l.code, qty: l.qty,
        s_warehouse: stv.from, t_warehouse: stv.to
      }))
    });
    await log(`ERPNext: Stock Entry ${data.name} (${stv.from} → ${stv.to}) for ${stv.order || "manual transfer"}`);
    return { stvRef: data.name };
  } catch (e) {
    await log(`ERPNext: Stock Transfer ${stv.ref} mirrored locally only (${e.message})`);
    return { stvRef: stv.ref };
  }
}

async function postReturn(ret) {
  const data = await createOnce("Delivery Note",
    [["po_no", "=", ret.ref], ["is_return", "=", 1]],
    {
      customer: ret.customerName, is_return: 1, po_no: ret.ref, ...(ret.dn ? { return_against: ret.dn } : {}),
      items: ret.lines.map(l => ({ item_code: l.code, qty: -l.qty, rate: l.price, uom: l.uom }))
    });
  await store.addErpDoc("ret", { ...ret, erpRef: data.name, status: ret.status || "Posted" });
  await log(`ERPNext: Return ${data.name} posted for order ${ret.order}`);
  return { ok: true };
}

async function postCreditNote(cn) {
  try {
    const data = await createOnce("Sales Invoice",
      [["po_no", "=", cn.ref], ["is_return", "=", 1]],
      {
        customer: cn.customerName, is_return: 1, po_no: cn.ref,
        items: cn.lines.map(l => ({ item_code: l.code, qty: -l.qty, rate: l.price, uom: l.uom }))
      });
    await log(`ERPNext: Credit Note ${data.name} issued against return ${cn.rma}`);
    return { cnRef: data.name };
  } catch (e) {
    await log(`ERPNext: Credit Note ${cn.ref} mirrored locally only (${e.message})`);
    return { cnRef: cn.ref };
  }
}

async function postInvoice(inv) {
  const data = await createOnce("Sales Invoice",
    [["po_no", "=", inv.ref], ["is_return", "=", 0]],
    {
      customer: inv.customerName, po_no: inv.ref,
      items: inv.lines.map(l => ({ item_code: l.code, qty: l.qty, rate: l.price, uom: l.uom }))
    });
  await store.addErpDoc("inv", { ...inv, erpRef: data.name, status: "Issued to EGA" });
  await log(`ERPNext: Sales Invoice ${data.name} issued to ${inv.customerName}`);
  return { ok: true, invRef: data.name };
}

module.exports = {
  createSalesOrder, updateSalesOrderPlanning, cancelSalesOrder,
  createDeliveryNote, createStockTransfer, postReturn, postCreditNote, postInvoice
};
