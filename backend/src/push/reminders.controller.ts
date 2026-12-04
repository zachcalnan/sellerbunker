import { Body, Controller, Get, Param, Post, Req, UseGuards } from '@nestjs/common';
import { ClerkAuthGuard } from '../auth/clerk-auth.guard';
import { RemindersService } from './reminders.service';

@Controller('reminders')
@UseGuards(ClerkAuthGuard)
export class RemindersController {
  constructor(private readonly reminders: RemindersService) {}

  @Get()
  list(@Req() req: { user: { userId: string } }) {
    return this.reminders.list(req.user.userId);
  }

  @Get('due')
  due(@Req() req: { user: { userId: string } }) {
    return this.reminders.due(req.user.userId);
  }

  @Post()
  create(
    @Req() req: { user: { userId: string } },
    @Body() body: { note?: string; remindAt?: string },
  ) {
    return this.reminders.create(req.user.userId, body);
  }

  @Post(':id/dismiss')
  dismiss(@Req() req: { user: { userId: string } }, @Param('id') id: string) {
    return this.reminders.dismiss(req.user.userId, id);
  }

  @Post(':id/snooze')
  snooze(@Req() req: { user: { userId: string } }, @Param('id') id: string) {
    return this.reminders.snooze(req.user.userId, id);
  }
}
