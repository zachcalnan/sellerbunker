# Seller Dashboard (SellerToolkit Clone)

A modern e-commerce seller dashboard for managing multi-marketplace operations (Amazon, eBay, Walmart, etc.)

## 🏗️ Architecture

- **Frontend**: Next.js 16 + TypeScript + TailwindCSS
- **Backend**: NestJS + TypeScript
- **Database**: PostgreSQL (via Prisma ORM)
- **Cache/Queue**: Redis
- **Infrastructure**: Docker Compose for local development

## 🚀 Getting Started

### Prerequisites

- Node.js 20+
- Docker & Docker Compose
- npm or yarn

### Setup Steps

1. **Clone the repository**
   ```bash
   git clone <your-repo-url>
   cd seller-dashboard
   ```

2. **Start PostgreSQL and Redis**
   ```bash
   docker-compose up -d
   ```

3. **Set up Backend**
   ```bash
   cd backend
   
   # Create .env file (copy from .env.example if needed)
   # DATABASE_URL="postgresql://root:root@localhost:5432/sellertoolkit?schema=public"
   # REDIS_URL="redis://localhost:6379"
   # JWT_SECRET="your-secret-key"
   # PORT=3001
   
   # Install dependencies
   npm install
   
   # Generate Prisma Client
   npx prisma generate
   
   # Run migrations
   npx prisma migrate dev --name init
   
   # Start dev server
   npm run start:dev
   ```

4. **Set up Frontend**
   ```bash
   cd frontend
   
   # Create .env.local file
   # NEXT_PUBLIC_API_URL=http://localhost:3001
   
   # Install dependencies
   npm install
   
   # Start dev server
   npm run dev
   ```

5. **Access the application**
   - Frontend: http://localhost:3000
   - Backend API: http://localhost:3001/api

## 📁 Project Structure

```
seller-dashboard/
├── backend/
│   ├── src/
│   │   ├── prisma/          # Prisma service & module
│   │   ├── redis/           # Redis service & module
│   │   ├── auth/            # Authentication module (TODO)
│   │   ├── products/        # Products module (TODO)
│   │   ├── orders/          # Orders module (TODO)
│   │   ├── inventory/       # Inventory module (TODO)
│   │   └── app.module.ts
│   ├── prisma/
│   │   └── schema.prisma    # Database schema
│   └── package.json
├── frontend/
│   ├── app/                 # Next.js app directory
│   └── package.json
└── docker-compose.yml        # PostgreSQL + Redis
```

## 🗄️ Database Schema

The MVP includes:

- **Users**: Seller accounts
- **SellerAccounts**: Marketplace connections (Amazon, eBay, etc.)
- **Products**: SKUs, ASINs, product details
- **Orders**: Order history with profit calculations
- **Inventory**: Current stock levels

## 🔐 Environment Variables

### Backend (.env)
```env
DATABASE_URL=postgresql://root:root@localhost:5432/sellertoolkit?schema=public
REDIS_URL=redis://localhost:6379
JWT_SECRET=your-secret-key
PORT=3001
FRONTEND_URL=http://localhost:3000
```

### Frontend (.env.local)
```env
NEXT_PUBLIC_API_URL=http://localhost:3001
```

## Render Test Environment

The repo now includes:

- `render.yaml` for provisioning an isolated test frontend, backend, Postgres, and Redis stack on Render
- `backend/.env.render.example` and `frontend/.env.render.example` for test/staging env templates
- `docs/render-test-environment.md` for the full setup order, Clerk checklist, and Amazon enablement checklist

## Server-to-server API (API key)

These routes skip Clerk JWT and authenticate with the `x-api-key` header (`SELLERBUNKER_API_KEY`). They act as the org in `SELLERBUNKER_API_ORG_ID`.

- `GET /api/amazon/replenish/smart-api-key` — smart replenishment
- `POST /api/amazon/fees-estimate-api-key` — read-only Amazon UK fee estimates for up to 20 ASINs (does not need to be in your catalog; no DB writes)
- `GET /api/repricer/export-api-key?take=100&cursor=<selectedSkuId>&enabledOnly=false` — read-only repricer export: per selected SKU the rule set (rule 1, rule 2, chain), SKU min price, computed floor/ceiling, protected floor, Smart Repricing state, fee model, stock, COGS, current listed price and latest repricer log (Buy Box, lowest competitor, reference price, hold reason), plus the org rule library and VAT setting. `take` 1–500 (default 100); follow `page.nextCursor`. No SP-API calls, no DB writes

- `GET /api/orders/export-api-key?since=<ISO>&until=<ISO>&take=100&cursor=<orderItemId>&sku=<sku>&asin=<asin>` — read-only orders export from the stored `orders` / `order_items` tables (SP-API order sync). Per order line: Amazon order id, purchase date, last update, order status, fulfilment channel (AFN/MFN), sales channel/marketplace, SKU, ASIN, title, quantity, item price, item tax, promotion discount, shipping price, Amazon fees (and settled fee split), net proceeds, COGS, profit and ROI, and cancelled / returned / unfulfillable flags. Also a per-SKU summary (units, orders, revenue, profit, ROI, min/max unit price; cancelled/returned lines excluded and counted as `excludedUnits`) and data freshness (`ordersLastSyncedAt`). `since` defaults to 30 days before `until` (default now); window max 400 days. `take` 1–500 (default 100); follow `page.nextCursor`. Scoped server-side to members of `SELLERBUNKER_API_ORG_ID`. Buyer PII (names, emails, addresses, phone numbers) is never returned: raw Amazon payloads are only read for whitelisted fields. No SP-API calls, no DB writes

Example:

```bash
curl -sS -X POST "https://www.sellerbunker.com/api/amazon/fees-estimate-api-key" \
  -H "content-type: application/json" \
  -H "x-api-key: $SELLERBUNKER_API_KEY" \
  -d '{"items":[{"asin":"B09SV93C9H","price":19.99}],"fulfilment":"FBA"}'
```

## 📝 Next Steps

1. ✅ Database schema created
2. ✅ Prisma + Redis configured
3. ⏳ Authentication module
4. ⏳ Products CRUD
5. ⏳ Orders ingestion service
6. ⏳ Dashboard UI
7. ⏳ Marketplace API integrations (Amazon SP-API, eBay, etc.)

## 🛠️ Development

- Backend runs on port 3001
- Frontend runs on port 3000
- PostgreSQL on port 5432
- Redis on port 6379

## 📚 Tech Stack Details

- **NestJS**: Modular, scalable backend framework
- **Prisma**: Type-safe database ORM
- **Next.js**: React framework with SSR
- **PostgreSQL**: Robust relational database
- **Redis**: Caching and job queues
