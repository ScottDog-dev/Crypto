// Copyright (c) 2025-2026 Scott Thomas Reynolds. All rights reserved.
import type { VercelRequest, VercelResponse } from '@vercel/node';
import { neon } from '@neondatabase/serverless';

const sql = neon(process.env.DATABASE_URL!);
const ADMIN_EMAIL = 'beartec@beartec.uk';

export default async function handler(req: VercelRequest, res: VercelResponse) {
  // Handle CORS preflight
  if (req.method === 'OPTIONS') {
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, DELETE, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
    return res.status(200).end();
  }

  try {
    const { id } = req.query;
    
    if (req.method === 'DELETE') {
      // Parse body - Vercel may not auto-parse for DELETE
      let body = req.body;
      if (typeof body === 'string') {
        try {
          body = JSON.parse(body);
        } catch {
          body = {};
        }
      }
      
      const email = body?.email;
      
      if (email !== ADMIN_EMAIL) {
        return res.status(403).json({ error: 'Admin access required', receivedEmail: email });
      }
      
      await sql`DELETE FROM feedback_board WHERE id = ${id as string}`;
      return res.status(200).json({ success: true });
    }
    
    return res.status(405).json({ error: `Method ${req.method} not allowed` });
  } catch (error: any) {
    console.error('Feedback board error:', error);
    return res.status(500).json({ error: error.message });
  }
}
