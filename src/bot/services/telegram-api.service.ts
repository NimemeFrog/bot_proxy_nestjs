import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';

type FileType = 'photo' | 'document' | 'audio' | 'video' | 'animation';

interface SendFileOptions
{
	caption?: string;
	contentType?: string;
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
 *const [imageBuffer, documentBuffer] = await Promise.all([
 *    readFile(join(process.cwd(), 'dist', 'public', 'preview.jpg')),
 *    readFile(join(process.cwd(), 'dist', 'public', 'DOCUMENT1.pdf')),
 *]);
 *
 *await this.telegramApi.sendPhoto(chatId, imageBuffer, 'preview.jpg', ctx.t('greeting'));
 *await this.telegramApi.sendDocument(chatId, documentBuffer, 'DOCUMENT1.pdf', ctx.t('greeting'));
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
	 * @param buffer — бинарные данные файла (читайте через `readFileSync`)
	 * @param filename — имя файла с расширением (`'report.pdf'`, `'video.mp4'`)
	 * @param options — `{ caption?, contentType? }`
	 *
	 * @example
	 * const data = readFileSync('resume.pdf');
	 * await api.sendFile(chatId, 'document', data, 'resume.pdf', {
	 *   caption: 'Резюме',
	 * });
	 */
	async sendFile(
		chatId: number | string,
		fileType: FileType,
		buffer: Buffer,
		filename: string,
		options: SendFileOptions = {},
	): Promise<void>
	{
		const url = `${this.proxyUrl}/bot${this.botToken}/send${
			fileType.charAt(0).toUpperCase() + fileType.slice(1)
		}`;

		const formData = new FormData();
		formData.append('chat_id', String(chatId));

		const blob = new Blob([new Uint8Array(buffer)], {
			type: options.contentType ?? 'application/octet-stream',
		});
		formData.append(fileType, blob, filename);

		if (options.caption)
		{
			formData.append('caption', options.caption);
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

				const result = await response.json() as { ok: boolean; description?: string };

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

		throw lastError ?? new Error(`send${fileType} failed after ${maxRetries} attempts`);
	}

	/**
	 * Отправляет фото.
	 *
	 * @param chatId — ID чата
	 * @param buffer — Buffer с JPEG/PNG
	 * @param filename — например 'preview.jpg' или 'photo.png'
	 * @param caption — опциональная подпись
	 *
	 * @example
	 * const buf = readFileSync('preview.jpg');
	 * await telegramApi.sendPhoto(chatId, buf, 'preview.jpg', 'Привет!');
	 */
	async sendPhoto(
		chatId: number | string,
		buffer: Buffer,
		filename: string,
		caption?: string,
	): Promise<void>
	{
		await this.sendFile(chatId, 'photo', buffer, filename, {
			caption,
			contentType: 'image/jpeg',
		});
	}

	/**
	 * Отправляет документ (PDF, ZIP, DOCX и т.д.).
	 *
	 * @param chatId — ID чата
	 * @param buffer — Buffer с содержимым файла
	 * @param filename — полное имя файла с расширением
	 * @param caption — опциональная подпись
	 *
	 * @example
	 * const buf = readFileSync('DOCUMENT1.pdf');
	 * await telegramApi.sendDocument(chatId, buf, 'DOCUMENT1.pdf');
	 *
	 * @example
	 * const zipBuf = readFileSync('archive.zip');
	 * await telegramApi.sendDocument(chatId, zipBuf, 'archive.zip');
	 */
	async sendDocument(
		chatId: number | string,
		buffer: Buffer,
		filename: string,
		caption?: string,
	): Promise<void>
	{
		await this.sendFile(chatId, 'document', buffer, filename, {
			caption,
			contentType: 'application/octet-stream',
		});
	}

	/**
	 * Отправляет аудиофайл (MP3, OGG, WAV и т.д.).
	 *
	 * @param chatId — ID чата
	 * @param buffer — Buffer с аудио
	 * @param filename — имя файла, например 'track.mp3'
	 * @param caption — опциональная подпись
	 *
	 * @example
	 * const buf = readFileSync('track.mp3');
	 * await telegramApi.sendAudio(chatId, buf, 'track.mp3');
	 */
	async sendAudio(
		chatId: number | string,
		buffer: Buffer,
		filename: string,
		caption?: string,
	): Promise<void>
	{
		await this.sendFile(chatId, 'audio', buffer, filename, {
			caption,
			contentType: 'audio/mpeg',
		});
	}

	/**
	 * Отправляет видео (MP4, AVI, MOV).
	 *
	 * @param chatId — ID чата
	 * @param buffer — Buffer с видео
	 * @param filename — имя файла, например 'video.mp4'
	 * @param caption — опциональная подпись
	 *
	 * @example
	 * const buf = readFileSync('video.mp4');
	 * await telegramApi.sendVideo(chatId, buf, 'video.mp4', 'Моё видео');
	 */
	async sendVideo(
		chatId: number | string,
		buffer: Buffer,
		filename: string,
		caption?: string,
	): Promise<void>
	{
		await this.sendFile(chatId, 'video', buffer, filename, {
			caption,
			contentType: 'video/mp4',
		});
	}
}
