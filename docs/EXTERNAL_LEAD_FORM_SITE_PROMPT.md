# Prompt for the other site (external form project)

Copy everything below the line into your other project’s AI chat so it can wire the form to this CMS backend.

---

## Context

Our marketing / external website has a contact or lead form. When the user submits it, the browser or server must **POST JSON** to the CMS Organization backend lead import endpoint.

**Field names:** Use the exact **`field_name`** values you will get from the CRM admin (Admin Center → Field management → Leads). The backend resolves each incoming `field_name` to its official `field_label` and stores **only labels** in `custom_fields` on the created lead.

## CMS server environment variables (deploy this backend)

Set on the **CMS Organization Node backend** (not necessarily on the external site):

| Variable | Purpose |
|----------|---------|
| `LEAD_EXTERNAL_FORM_SECRET` | **Required.** Shared secret; the form request must send the same value in `X-Lead-Import-Secret` (or Bearer). |

Log file path on the server: `cms_organization_backend/logs/lead-external-import.log` (JSON Lines: one object per request with `ts`, `ip`, `method`, `path`, redacted `headers`, and `body`; `logs/` is gitignored).

## Backend endpoint (CMS Organization)

- **Method:** `POST`
- **URL:** `{API_BASE_URL}/api/leads/public/import-form`  
  Replace `{API_BASE_URL}` with the real backend base (e.g. `https://your-api.example.com` — no trailing slash).
- **Headers:**
  - `Content-Type: application/json`
  - `X-Lead-Import-Secret: <same value as LEAD_EXTERNAL_FORM_SECRET on the server>`  
    Alternative: `Authorization: Bearer <same secret>`
- **Body:** JSON object. Keys must match the **Admin Center `field_name`** values you were given for this form (coordinate with the CRM admin). Values are whatever the user entered (strings, numbers, etc.).

Example shape (keys are placeholders—replace with your real `field_name` list):

```json
{
  "Field_1": "Jane",
  "Field_2": "Doe",
  "Field_3": "jane@example.com",
  "Field_4": "Message text"
}
```

You may also send a nested `custom_fields` object; it will be merged into the saved lead’s `custom_fields`.

## Server-side mapping rules now active

- Incoming `Field_*` keys are mapped into lead `custom_fields`.
- For each `field_name`, backend resolves `field_label` with `entity_type=leads`, then stores:
  - `custom_fields[field_label] = value` (field_name keys are not stored)
- Key normalization:
  - `Field_69` and `Field 69` are treated the same
- Backend also appends:
  - `Field_69 = "Frontend Form"`
  - `Field_70 = current timestamp when lead is created`
  - `Field_4 = "New"`
- For `Field_23`:
  - Treat incoming value as **job record_number**
  - If job found, replace `Field_23` value with matched job `id`
  - If not found, fallback to `published_job_title` (exact key name) and try match by `job_title`

## CORS (only if submitting from the browser)

The CMS backend allows the header `X-Lead-Import-Secret` in CORS. The external site’s origin may need to be added to the backend’s `ALLOWED_ORIGINS` (or dev CORS `true`) if you use `fetch` from the browser. **Prefer a server-side POST** (Next.js Route Handler, server action, PHP, etc.) so the secret never appears in client-side JavaScript.

## Success response

- **201** — lead created and request logged.
- **500** — logged succeeded but lead creation/mapping failed.

Errors: **401** wrong/missing secret, **503** if the server has no `LEAD_EXTERNAL_FORM_SECRET` configured.

## Task for this codebase

1. On form submit, build a JSON object whose keys are exactly the **`field_name`** values the CRM admin specified for this integration.
2. POST that JSON to `{API_BASE_URL}/api/leads/public/import-form` with `Content-Type: application/json` and `X-Lead-Import-Secret`.
3. Do not expose the secret in client bundles; use a server route if possible.
4. Handle HTTP errors and show a generic success/error message to the user.
5. If the stack is Next.js App Router, add a Route Handler (e.g. `app/api/lead-forward/route.ts`) that reads the form, adds the secret from `process.env`, and `fetch`es the CMS URL.

---

_End of prompt._
