import express from 'express';
import cors from 'cors';
import "dotenv/config";
import { MongoClient } from 'mongodb';
import { healthRouter } from './src/routes/health.js';
import { createMeRouter } from './src/routes/me.js';
import { createAdminRouter } from './src/routes/admin.js';
import { createBookingsRouter } from './src/routes/bookings.js';
import { createRequireAuth } from './src/middleware/auth.js';
import { requireRole } from './src/middleware/require-role.js';
import { ensureIndexes } from './src/db/indexes.js';

const app = express();
const port = process.env.PORT || 5000;

// Middleware
app.use(express.json());
app.use(cors());

const client = new MongoClient(process.env.MONGODB_URI);

export async function connectToMongoDB() {
  try {
    await client.connect();
    console.log("You successfully connected to MongoDB!");
    return client;
  } catch (err) {
    console.dir(err);
  }
}
const connectedClient = await connectToMongoDB();

// The connection string carries no database name, so select it explicitly.
const db = connectedClient
  ? connectedClient.db(process.env.MONGODB_DB ?? 'Auto-Hire')
  : null;
const requireAuth = createRequireAuth(db);

// Indexes are ensured after connecting and awaited so the first booking
// does not race their creation. Failures are logged inside, never fatal.
if (db) {
  await ensureIndexes(db);
}

app.get('/', (req, res) => {
  res.send('Auto-Hire is Hiring!');
});

app.use('/', healthRouter);
app.use('/api/me', createMeRouter(requireAuth));
app.use('/api/admin', createAdminRouter(requireAuth, requireRole, { db }));
app.use(
  '/api/bookings',
  createBookingsRouter(requireAuth, requireRole, { db, client })
);

app.listen(port, () => {
  console.log(`Auto-Hire is listening on port ${port}`);
});