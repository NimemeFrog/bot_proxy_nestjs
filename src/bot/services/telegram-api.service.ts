import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Api } from 'grammy';

type FileType = 'photo' | 'document' | 'audio' | 'video' | 'animation';

export interface MediaGroupBufferItem
{
	/** Тип медиафайла */
	type: 'photo' | 'video' | 'document' | 'audio';
	/** Бинарные данные файла */
	buffer: Buffer;
	/** Имя файла (например, 'image.jpg') */
	filename: string;
	/** MIME-тип файла (по умолчанию application/octet-stream или стандартный для типа) */
	contentType?: string;
	/** Любые дополнительные свойства (caption, parse_mode, has_spoiler и т.д.) */
	[key: string]: any;
}

/**
 * Замена grammY `InputFile` для отправки файлов через Cloudflare Worker.
 *
 * Проблема: grammY шлёт файлы стримом.
 * Cloudflare Worker теряет тело запроса при проксировании такого стрима.
 *
 * Решение: нативный `FormData` - Node.js сам собирает multipart и
 * вычисляет `Content-Length`, поэтому Worker передаёт запрос без потерь.
 *
 * Все методы принимают уже готовый `Buffer`. Файл читаете вы сами
 * перед вызовом (асинхронно, без блокировки event loop).
 *
 * При ошибках делает до 3 повторных попыток с таймаутом 20 секунд
 * и экспоненциальной задержкой (1с, 2с, 4с).
 *
 * Прежде чем использовать - добавьте нужные форматы в `nest-cli.json` и пересоберите `npm run build`.
 *
 * @example
 * import { readFile } from 'node:fs/promises';
 * 
 * const [imageBuffer, documentBuffer] = await Promise.all([
 *    readFile(join(process.cwd(), 'dist', 'public', 'preview.jpg')),
 *    readFile(join(process.cwd(), 'dist', 'public', 'DOCUMENT1.pdf')),
 * ]);
 *
 * await this.telegramApi.sendPhoto(chatId, imageBuffer, 'preview.jpg', { caption: ctx.t('greeting') });
 * await this.telegramApi.sendDocument(chatId, documentBuffer, 'DOCUMENT1.pdf', { caption: ctx.t('greeting') });
 */
@Injectable()
export class TelegramApiService
{
	private readonly botToken: string;
	private readonly proxyUrl: string;

	constructor(configService: ConfigService)
	{
		this.botToken = configService.getOrThrow<string>('BOT_TOKEN');
		this.proxyUrl = configService.getOrThrow<string>('PROXY_URL');
	}

	/**
	 * Базовый метод для всех типов файлов.
	 *
	 * Конструкция `${this.proxyUrl}/bot${this.botToken}/send${methodName}`
	 * подставляет название метода Telegram API (sendPhoto, sendDocument и т.д.).
	 *
	 * @param chatId — ID чата
	 * @param fileType — `'photo'` | `'document'` | `'audio'` | `'video'` | `'animation'`
	 * @param buffer — бинарные данные файла (читайте через `readFile`)
	 * @param filename — имя файла с расширением (`'report.pdf'`, `'video.mp4'`)
	 * @param options — Все доступные опции API Telegram (caption, reply_markup, parse_mode) + contentType
	 *
	 * @example
	 * import { readFile } from 'node:fs/promises';
	 * 
	 * const data = await readFile('resume.pdf');
	 * await api.sendFile(chatId, 'document', data, 'resume.pdf', {
	 *   caption: 'Резюме',
	 *   parse_mode: 'HTML'
	 * });
	 */
	async sendFile(
		chatId: number | string,
		fileType: FileType,
		buffer: Buffer,
		filename: string,
		options: Record<string, any> = {},
	): Promise<void>
	{
		const url = `${this.proxyUrl}/bot${this.botToken}/send${
			fileType.charAt(0).toUpperCase() + fileType.slice(1)
		}`;

		const formData = new FormData();
		formData.append('chat_id', String(chatId));

		const { contentType, ...telegramOptions } = options;

		const blob = new Blob([new Uint8Array(buffer)], {
			type: contentType ?? 'application/octet-stream',
		});
		formData.append(fileType, blob, filename);

		for (const [key, value] of Object.entries(telegramOptions))
		{
			if (value === undefined || value === null) continue;

			if (typeof value === 'object')
			{
				formData.append(key, JSON.stringify(value));
			}
			else
			{
				formData.append(key, String(value));
			}
		}

		const maxRetries = 3;
		let lastError: Error | null = null;

		for (let attempt = 0; attempt < maxRetries; attempt++)
		{
			if (attempt > 0)
			{
				await new Promise((r) => setTimeout(r, 2 ** attempt * 500));
			}

			const controller = new AbortController();
			const timeout = setTimeout(() => controller.abort(), 20_000);

			try
			{
				const response = await fetch(url, {
					method: 'POST',
					body: formData,
					signal: controller.signal,
				});

				const result = (await response.json()) as {
					ok: boolean;
					description?: string;
				};

				if (!result.ok)
				{
					throw new Error(`Telegram API: ${result.description}`);
				}

				return;
			}
			catch (error)
			{
				clearTimeout(timeout);
				lastError = error instanceof Error ? error : new Error(String(error));

				if (lastError.name === 'AbortError')
				{
					lastError = new Error(`Timeout (20s) — ${fileType} не отправился`);
				}

				if (attempt < maxRetries - 1)
				{
					continue;
				}
			}
			finally
			{
				clearTimeout(timeout);
			}
		}

		throw (
			lastError
				?? new Error(`send${fileType} failed after ${maxRetries} attempts`)
		);
	}

	/**
	 * Отправляет фото.
	 *
	 * @param chatId — ID чата
	 * @param buffer — Buffer с JPEG/PNG
	 * @param filename — например 'preview.jpg' или 'photo.png'
	 * @param options — опциональные параметры из API Telegram + contentType
	 *
	 * @example
	 * import { readFile } from 'node:fs/promises';
	 * 
	 * const buf = await readFile('preview.jpg');
	 * await telegramApi.sendPhoto(chatId, buf, 'preview.jpg', {
	 *     caption: 'Привет!',
	 *     has_spoiler: true
	 * });
	 */
	async sendPhoto(
		chatId: number | string,
		buffer: Buffer,
		filename: string,
		options?: Parameters<Api['sendPhoto']>[2] & { contentType?: string },
	): Promise<void>
	{
		await this.sendFile(chatId, 'photo', buffer, filename, {
			...options,
			contentType: options?.contentType ?? 'image/jpeg',
		});
	}

	/**
	 * Отправляет документ (PDF, ZIP, DOCX и т.д.).
	 *
	 * @param chatId — ID чата
	 * @param buffer — Buffer с содержимым файла
	 * @param filename — полное имя файла с расширением
	 * @param options — опциональные параметры из API Telegram + contentType
	 *
	 * @example
	 * import { readFile } from 'node:fs/promises';
	 * 
	 * const buf = await readFile('DOCUMENT1.pdf');
	 * await telegramApi.sendDocument(chatId, buf, 'DOCUMENT1.pdf');
	 *
	 * @example
	 * import { readFile } from 'node:fs/promises';
	 * 
	 * const zipBuf = await readFile('archive.zip');
	 * await telegramApi.sendDocument(chatId, zipBuf, 'archive.zip', { caption: 'Мой архив' });
	 */
	async sendDocument(
		chatId: number | string,
		buffer: Buffer,
		filename: string,
		options?: Parameters<Api['sendDocument']>[2] & { contentType?: string },
	): Promise<void>
	{
		await this.sendFile(chatId, 'document', buffer, filename, {
			...options,
			contentType: options?.contentType ?? 'application/octet-stream',
		});
	}

	/**
	 * Отправляет аудиофайл (MP3, OGG, WAV и т.д.).
	 *
	 * @param chatId — ID чата
	 * @param buffer — Buffer с аудио
	 * @param filename — имя файла, например 'track.mp3'
	 * @param options — опциональные параметры из API Telegram + contentType
	 *
	 * @example
	 * import { readFile } from 'node:fs/promises';
	 * 
	 * const buf = await readFile('track.mp3');
	 * await telegramApi.sendAudio(chatId, buf, 'track.mp3', { performer: 'Моцарт', title: 'Реквием' });
	 */
	async sendAudio(
		chatId: number | string,
		buffer: Buffer,
		filename: string,
		options?: Parameters<Api['sendAudio']>[2] & { contentType?: string },
	): Promise<void>
	{
		await this.sendFile(chatId, 'audio', buffer, filename, {
			...options,
			contentType: options?.contentType ?? 'audio/mpeg',
		});
	}

	/**
	 * Отправляет видео (MP4, AVI, MOV).
	 *
	 * @param chatId — ID чата
	 * @param buffer — Buffer с видео
	 * @param filename — имя файла, например 'video.mp4'
	 * @param options — опциональные параметры из API Telegram + contentType
	 *
	 * @example
	 * import { readFile } from 'node:fs/promises';
	 * 
	 * const buf = await readFile('video.mp4');
	 * await telegramApi.sendVideo(chatId, buf, 'video.mp4', { caption: 'Моё видео', supports_streaming: true });
	 */
	async sendVideo(
		chatId: number | string,
		buffer: Buffer,
		filename: string,
		options?: Parameters<Api['sendVideo']>[2] & { contentType?: string },
	): Promise<void>
	{
		await this.sendFile(chatId, 'video', buffer, filename, {
			...options,
			contentType: options?.contentType ?? 'video/mp4',
		});
	}

	/**
	 * Отправляет группу медиафайлов (альбом).
	 * От 2 до 10 элементов согласно ограничениям Telegram API.
	 *
	 * Для мультипарт-отправки группы файлов используется синтаксис `attach://<имя_поля>`,
	 * где `<имя_поля>` — это ключ, под которым файл лежит в FormData.
	 *
	 * @param chatId — ID чата
	 * @param media — Массив файлов для отправки
	 * @param options — Дополнительные параметры (например, reply_to_message_id)
	 *
	 * @example
	 * import { readFile } from 'node:fs/promises';
	 * 
	 * const photoBuf = await readFile('photo.jpg');
	 * const videoBuf = await readFile('video.mp4');
	 *
	 * await api.sendMediaGroup(chatId, [
	 *   { type: 'photo', buffer: photoBuf, filename: 'photo.jpg', caption: 'Мое фото' },
	 *   { type: 'video', buffer: videoBuf, filename: 'video.mp4', contentType: 'video/mp4' }
	 * ]);
	 */
	async sendMediaGroup(
		chatId: number | string,
		media: MediaGroupBufferItem[],
		options: Record<string, any> = {},
	): Promise<void>
	{
		const url = `${this.proxyUrl}/bot${this.botToken}/sendMediaGroup`;
		const formData = new FormData();
		formData.append('chat_id', String(chatId));

		const mediaArray: any = [];

		for (let i = 0; i < media.length; i++)
		{
			const item = media[i];
			const attachName = `file${i}`;

			const blob = new Blob([new Uint8Array(item.buffer)], {
				type: item.contentType ?? 'application/octet-stream',
			});

			formData.append(attachName, blob, item.filename);

			const { buffer, filename, contentType, type, ...restTelegramOptions } = item;

			mediaArray.push({
				type,
				media: `attach://${attachName}`,
				...restTelegramOptions,
			});
		}

		formData.append('media', JSON.stringify(mediaArray));

		for (const [key, value] of Object.entries(options))
		{
			if (value === undefined || value === null) continue;

			if (typeof value === 'object')
			{
				formData.append(key, JSON.stringify(value));
			}
			else
			{
				formData.append(key, String(value));
			}
		}

		const maxRetries = 3;
		let lastError: Error | null = null;

		for (let attempt = 0; attempt < maxRetries; attempt++)
		{
			if (attempt > 0)
			{
				await new Promise((r) => setTimeout(r, 2 ** attempt * 500));
			}

			const controller = new AbortController();
			const timeout = setTimeout(() => controller.abort(), 20_000);

			try
			{
				const response = await fetch(url, {
					method: 'POST',
					body: formData,
					signal: controller.signal,
				});

				const result = (await response.json()) as {
					ok: boolean;
					description?: string;
				};

				if (!result.ok)
				{
					throw new Error(`Telegram API: ${result.description}`);
				}

				return;
			}
			catch (error)
			{
				clearTimeout(timeout);
				lastError = error instanceof Error ? error : new Error(String(error));

				if (lastError.name === 'AbortError')
				{
					lastError = new Error(`Timeout (20s) — MediaGroup не отправилась`);
				}

				if (attempt < maxRetries - 1)
				{
					continue;
				}
			}
			finally
			{
				clearTimeout(timeout);
			}
		}

		throw (
			lastError
				?? new Error(`sendMediaGroup failed after ${maxRetries} attempts`)
		);
	}
}
