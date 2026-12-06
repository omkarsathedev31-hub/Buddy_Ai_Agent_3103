import type http from 'node:http';
import { handleVercelRequest, type VercelIncomingRequest } from '../server/vercel-handler.ts';

export default async function handler(
  req: VercelIncomingRequest,
  res: http.ServerResponse
): Promise<void> {
  await handleVercelRequest(req, res, { defaultPath: '/api/health' });
}
