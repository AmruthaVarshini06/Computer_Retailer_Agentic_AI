# Retail Quote AI

Dataset-driven computer retail advisor for catalog search, GST quotations, vendor approval, and customer payment status.

## Requirements

- Node.js 22 or later
- A Gemini API key
- An initial vendor username and strong password

## Setup

```powershell
npm install --legacy-peer-deps
Copy-Item .env.example .env
```

Set these values in `.env`:

```text
GEMINI_API_KEY=your_gemini_api_key
VENDOR_USERNAME=storeowner
VENDOR_PASSWORD=use_a_unique_password_with_at_least_12_characters
PORT=3000
DATABASE_PATH=retail.db
CUSTOMER_PDF_STORAGE_DIR=customer-pdfs
```

When the database has no vendor accounts, the server creates the initial owner account from `VENDOR_USERNAME` and `VENDOR_PASSWORD`. Keep these values private; after the account is created, the owner can add and remove individual vendor accounts in the vendor workspace. Vendor passwords are stored as scrypt hashes.

Customers can register with their name, email, and a password of at least 12 characters. Customers and vendors sign in through separate roles. Customer endpoints and quotation ownership require a customer session; inventory, configuration, and order administration require a vendor session.

Sessions use HTTP-only, same-site cookies and expire after eight hours. In production, serve the app over HTTPS so cookies are marked secure. Authentication attempts are rate-limited per client IP.

Vendors can edit existing products, add products individually, or upload a CSV/XLSX inventory file in the vendor workspace. Manual entries are appended and product edits update the selected record; uploading a file replaces the current inventory.

Customers can attach a PDF quotation or requirements document to the AI Advisor. The Gemini AI service analyzes it to identify requirements and searches the current store inventory for relevant products. PDFs up to 25 MB are accepted; files over 10 MB are retained on the server and linked to the next quotation. The vendor workspace can view these attachments, and the application removes them after payment or vendor rejection. Gemini's processing copy may expire automatically within 48 hours, so `CUSTOMER_PDF_STORAGE_DIR` must point to persistent storage in deployments with ephemeral filesystems.

## Run

```powershell
npm run dev
```

Open `http://localhost:3000`.

## Verify

```powershell
npm run lint
npm test
npm run build
```

## Data

SQLite stores the store configuration, inventory, quotation status, and PDF attachment metadata in `retail.db` by default. Customer quotation documents are written under `quotes/`, large customer PDFs under `customer-pdfs/` by default, and the CSV quote log remains at `quotes_log.csv`. These runtime files are excluded from Git.
