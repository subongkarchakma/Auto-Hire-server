import express from 'express';
import cors from 'cors'

const app = express();
const port = process.env.PORT || 3000;

// Middleware
app.use(express.json());
app.use(cors());

app.get('/', (req, res) => {
  res.send('Auto-Hire is Hiring!');
});

app.listen(port, () => {
  console.log(`Auto-Hire is listening on port ${port}`);
});