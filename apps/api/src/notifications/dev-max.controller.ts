import { BadRequestException, Body, Controller, Get, NotFoundException, Post, Query } from '@nestjs/common';
import { Public } from '../auth/decorators/public.decorator';
import { NotificationDispatcher } from './dispatcher.job';
import { MaxBotService } from './max-bot.service';
import { NotificationScheduler } from './scheduler.job';
import type { SchedulePart } from './staff-schedule';
import { FakePushTransport, PushTransport } from './push.transport';

const PARTS: readonly SchedulePart[] = ['clients', 'escalations', 'coachPlans', 'digests', 'shiftGaps'];
import { FakeMaxTransport, MaxTransport, type FakeSentMessage } from './max.transport';

/**
 * Отладочные маршруты поддельного MAX — для смоука и разработки без бота.
 *
 * Существуют, только пока транспорт поддельный, а поддельным он бывает только
 * вне production (notifications.module.ts). Во всех остальных случаях — 404,
 * как если бы маршрутов не было вовсе.
 *
 * Смоук через них делает то, что в жизни делает MAX: присылает боту событие
 * «человек открыл ссылку» и смотрит, что бот ему ответил.
 */
@Public()
@Controller('dev/max')
export class DevMaxController {
  constructor(
    private readonly transport: MaxTransport,
    private readonly bot: MaxBotService,
    private readonly dispatcher: NotificationDispatcher,
    private readonly scheduler: NotificationScheduler,
    private readonly push: PushTransport,
  ) {}

  /** Событие MAX как есть: bot_started, bot_stopped, message_created. */
  @Post('events')
  async event(@Body() update: unknown): Promise<{ ok: true }> {
    this.fake();
    await this.bot.handle(update);

    return { ok: true };
  }

  /** Что ушло этому человеку в MAX, по порядку. */
  @Get('sent')
  sent(@Query('maxUserId') maxUserId: string): FakeSentMessage[] {
    return this.fake().sent.filter((message) => message.maxUserId === maxUserId);
  }

  /** Человек «остановил бота» так, что MAX об этом не сообщил: отправка получит 403. */
  @Post('stopped')
  stop(@Body() body: { maxUserId?: string }): { ok: true } {
    this.fake().stopped.add(String(body.maxUserId ?? ''));

    return { ok: true };
  }

  /** Один проход отправщика. Подставные часы доступны только с двумя поддельными транспортами. */
  @Post('dispatch')
  dispatch(@Body() body?: { now?: string }): Promise<{ claimed: number; sent: number }> {
    this.fake();

    if (body?.now === undefined) return this.dispatcher.runOnce();
    if (!(this.push instanceof FakePushTransport)) throw new NotFoundException();

    const now = typeof body.now === 'string' ? new Date(body.now) : new Date(NaN);
    const realNow = Date.now();
    if (!Number.isFinite(now.getTime()) || Math.abs(now.getTime() - realNow) > 11 * 60 * 60_000) {
      throw new BadRequestException('now — момент ISO-8601 не дальше 11 часов от текущего времени');
    }

    return this.dispatcher.runOnce(now);
  }

  /**
   * Один проход планировщика с подставным «сейчас»: напоминание за три часа
   * до начала смоук проверяет, не дожидаясь трёх часов. `parts` обязателен —
   * см. `NotificationScheduler.runOnce`.
   */
  @Post('schedule')
  schedule(@Body() body: { now?: string; parts?: string[] }): Promise<Record<string, number>> {
    this.fake();
    const now = body.now ? new Date(body.now) : new Date();
    const parts = new Set((body.parts ?? []).filter((part): part is SchedulePart => PARTS.includes(part as SchedulePart)));

    if (Number.isNaN(now.getTime()) || parts.size === 0) {
      throw new BadRequestException('now — момент ISO-8601, parts — clients, escalations, coachPlans или digests');
    }

    return this.scheduler.runOnce(now, parts);
  }

  private fake(): FakeMaxTransport {
    if (!(this.transport instanceof FakeMaxTransport)) {
      throw new NotFoundException();
    }

    return this.transport;
  }
}
