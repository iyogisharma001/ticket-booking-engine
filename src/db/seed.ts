import { pool } from './pool';

export async function seed(): Promise<void> {
  const showId = 'c46d41d5-c343-4ec1-9987-1f05a6743b83';
  await pool.query(
    `INSERT INTO shows (id,title,venue,starts_at,flash_sale) VALUES ($1,$2,$3,now() + interval '7 days',true)
     ON CONFLICT (id) DO NOTHING`,
    [showId, 'Neon Nights Live', 'Metro Arena']
  );
  const seats = Array.from({ length: 100 }, (_, i) => ({ row: String.fromCharCode(65 + Math.floor(i / 10)), number: (i % 10) + 1 }));
  for (const seat of seats) {
    await pool.query(`INSERT INTO showtime_seats (show_id,seat_id) VALUES ($1,$2) ON CONFLICT DO NOTHING`, [showId, `${seat.row}${seat.number}`]);
  }
  console.log(`Seeded show ${showId} and 100 seats. Example user ID: user-demo`);
}

if (require.main === module) seed().catch((error) => { console.error(error); process.exitCode = 1; }).finally(() => pool.end());
