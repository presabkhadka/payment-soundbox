import { Body, Controller, Get, HttpException, HttpStatus, Param, Post, Req, Res } from '@nestjs/common';
import { Allow, Ctx, Logger, Permission, RequestContext } from '@vendure/core';
import type { Request, Response } from 'express';

import { loggerCtx, ROUTE_PREFIX } from '../constants';
import { channelIdsInclude, PaymentAnnouncement } from '../entities/payment-announcement.entity';
import { receivePaymentAnnouncementsPermission } from '../permissions';
import { AnnouncementAudioService } from '../services/announcement-audio.service';
import { AnnouncementService } from '../services/announcement.service';
import { SseAnnouncementTransport } from '../transport/sse-announcement-transport';
import { AckStage, FilterOptions, PaymentAnnouncementPayload } from '../types';

const HEARTBEAT_MS = 25_000;

/**
 * REST endpoints for playback clients. All of them require the `ReceivePaymentAnnouncements`
 * permission on the channel selected by the request (`vendure-token` header), and only ever expose
 * announcements of that channel.
 */
@Controller(ROUTE_PREFIX)
export class PaymentAnnouncerController {
    constructor(
        private announcementService: AnnouncementService,
        private audioService: AnnouncementAudioService,
        private transport: SseAnnouncementTransport,
    ) {}

    /**
     * What a Soundbox screen can filter on: the channels this user may receive announcements for (with
     * their tokens, to open one stream per channel) and the payment methods of those channels.
     */
    @Get('filter-options')
    @Allow(receivePaymentAnnouncementsPermission.Permission)
    async filterOptions(@Ctx() ctx: RequestContext): Promise<FilterOptions> {
        const permission = receivePaymentAnnouncementsPermission.Permission as string;
        const channels = (ctx.session?.user?.channelPermissions ?? [])
            .filter(c => c.permissions.some(p => p === permission || p === Permission.SuperAdmin))
            .map(c => ({ id: String(c.id), code: c.code, token: c.token }));
        const paymentMethods = await this.announcementService.findPaymentMethods(
            ctx,
            channels.map(c => c.id),
        );
        return { channels, paymentMethods };
    }

    /** Server-Sent Events stream of announcements for the request's channel. */
    @Get('stream')
    @Allow(receivePaymentAnnouncementsPermission.Permission)
    async stream(@Ctx() ctx: RequestContext, @Req() req: Request, @Res() res: Response) {
        res.status(200);
        res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
        res.setHeader('Cache-Control', 'no-cache, no-transform');
        res.setHeader('Connection', 'keep-alive');
        res.setHeader('X-Accel-Buffering', 'no'); // disable nginx buffering
        res.flushHeaders();
        res.write('retry: 3000\n\n');

        const send = (payload: PaymentAnnouncementPayload) => {
            res.write(`id: ${payload.id}\nevent: announcement\ndata: ${JSON.stringify(payload)}\n\n`);
        };
        const unsubscribe = this.transport.subscribe(ctx.channelId, send);
        const heartbeat = setInterval(() => res.write(': ping\n\n'), HEARTBEAT_MS);
        heartbeat.unref?.();
        req.on('close', () => {
            clearInterval(heartbeat);
            unsubscribe();
        });

        // Catch the client up on recent, unplayed announcements (it ignores ids it has already played).
        try {
            for (const row of await this.announcementService.findReplayable(ctx.channelId)) {
                send(this.announcementService.toPayload(row));
            }
        } catch (e) {
            Logger.warn(`announcement.replay.failed reason=${(e as Error).message}`, loggerCtx);
        }
    }

    @Get('audio/:id')
    @Allow(receivePaymentAnnouncementsPermission.Permission)
    async audio(@Ctx() ctx: RequestContext, @Param('id') id: string, @Res() res: Response) {
        const row = await this.findForChannel(ctx, id);
        if (this.announcementService.isExpired(row)) {
            throw new HttpException('Announcement audio has expired', HttpStatus.GONE);
        }
        let audio;
        try {
            audio = await this.audioService.getAudio(row);
        } catch {
            throw new HttpException('Announcement audio is unavailable', HttpStatus.SERVICE_UNAVAILABLE);
        }
        res.status(200);
        res.setHeader('Content-Type', audio.contentType);
        res.setHeader('Content-Length', String(audio.buffer.length));
        res.setHeader('Cache-Control', 'private, no-store');
        res.end(audio.buffer);
    }

    @Post('announcements/:id/ack')
    @Allow(receivePaymentAnnouncementsPermission.Permission)
    async ack(@Ctx() ctx: RequestContext, @Param('id') id: string, @Body() body: { stage?: AckStage } | undefined) {
        const stage = body?.stage;
        if (stage !== 'delivered' && stage !== 'played') {
            throw new HttpException('stage must be "delivered" or "played"', HttpStatus.BAD_REQUEST);
        }
        const row = await this.findForChannel(ctx, id);
        const status = await this.announcementService.acknowledge(row, stage);
        return { id: String(row.id), status };
    }

    /** 404 for both "does not exist" and "belongs to another channel", so ids cannot be probed. */
    private async findForChannel(ctx: RequestContext, id: string): Promise<PaymentAnnouncement> {
        const row = /^[\w-]{1,64}$/.test(id) ? await this.announcementService.findOne(id) : null;
        if (!row || !channelIdsInclude(row.channelIds, ctx.channelId)) {
            throw new HttpException('Announcement not found', HttpStatus.NOT_FOUND);
        }
        return row;
    }
}
