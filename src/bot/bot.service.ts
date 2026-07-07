import { RedisAdapter } from '@grammyjs/storage-redis';
import { Injectable, Logger, OnModuleInit } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Bot, session } from 'grammy';
import Redis from 'ioredis';
import { CTX, SessionData } from './context';

@Injectable()
export class BotService implements OnModuleInit
{
	private readonly logger = new Logger(BotService.name);
	public readonly bot: Bot<CTX>;

	constructor(
		private readonly configService: ConfigService,
	)
	{
		const token = this.configService.getOrThrow<string>('BOT_TOKEN');
        const PROXY_URL = this.configService.getOrThrow<string>('PROXY_URL');

		this.bot = new Bot<CTX>(token, {
            client: {
                apiRoot: PROXY_URL,
            },
        });

		const redisInstance = new Redis(
			`redis://${this.configService.get<string>('REDIS_HOST')}:${
				this.configService.get<number>(
					'REDIS_PORT',
				)
			}`,
		);

		this.bot.use(
			session({
				initial: (): SessionData => ({
				}),
				storage: new RedisAdapter({
					instance: redisInstance,
					ttl: 60 * 60 * 24 * 14,
				}),
				getSessionKey: (ctx) =>
				{
					if (ctx.from?.id)
					{
						return ctx.from.id.toString();
					}

					return undefined;
				},
			}),
		);

        this.bot.command('start', async (ctx) => {
            await ctx.reply('Приветствую тебя в боте прокси!');
        })

		this.bot.catch(async (err) =>
		{
			const ctx = err.ctx;
			this.logger.error('Ошибка:', err.error);
			await ctx.reply("Что то пошло не так");
		});
	}

	onModuleInit()
	{
		this.start();
	}

	public start()
	{
		this.bot.start({
			onStart: (botInfo) =>
			{
				console.log(`Bot @${botInfo.username} started successfully!`);
			},
		});
	}
}
