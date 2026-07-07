import { Context, SessionFlavor } from 'grammy';

export interface SessionData
{
}

export type CTX = Context & SessionFlavor<SessionData>;
