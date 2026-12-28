import { Elysia } from 'elysia';
import { syncRoutes } from './sync';

export const libraryRoutes = new Elysia({ prefix: '/library' }).use(syncRoutes);
