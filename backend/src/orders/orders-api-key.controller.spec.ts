import { INestApplication } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { OrdersApiKeyController } from './orders-api-key.controller';
import { OrdersExportService } from './orders-export.service';

describe('GET /api/orders/export-api-key', () => {
  let app: INestApplication;
  const exportForApiKey = jest.fn(async () => ({ readOnly: true, items: [] }));
  const OLD_ENV = process.env;

  beforeAll(async () => {
    process.env = {
      ...OLD_ENV,
      SELLERBUNKER_API_KEY: 'test-key',
      SELLERBUNKER_API_ORG_ID: 'org-own',
    };
    const mod = await Test.createTestingModule({
      imports: [ConfigModule.forRoot({ isGlobal: true, ignoreEnvFile: true })],
      controllers: [OrdersApiKeyController],
      providers: [
        { provide: OrdersExportService, useValue: { exportForApiKey } },
      ],
    }).compile();
    app = mod.createNestApplication();
    app.setGlobalPrefix('api');
    await app.init();
  });

  afterAll(async () => {
    await app.close();
    process.env = OLD_ENV;
  });

  beforeEach(() => exportForApiKey.mockClear());

  it('rejects requests without a valid API key', async () => {
    await request(app.getHttpServer())
      .get('/api/orders/export-api-key')
      .expect(401);
    await request(app.getHttpServer())
      .get('/api/orders/export-api-key')
      .set('x-api-key', 'wrong')
      .expect(401);
    expect(exportForApiKey).not.toHaveBeenCalled();
  });

  it('uses the configured org, ignores caller org, clamps take', async () => {
    await request(app.getHttpServer())
      .get(
        '/api/orders/export-api-key?take=99999&orgId=someone-else&sku=N9-46CZ-2Z3N',
      )
      .set('x-api-key', 'test-key')
      .expect(200);
    expect(exportForApiKey).toHaveBeenCalledWith(
      'org-own',
      expect.objectContaining({
        take: 500,
        cursor: null,
        sku: 'N9-46CZ-2Z3N',
        asin: null,
      }),
    );
  });

  it('rejects malformed cursor, dates and filters', async () => {
    for (const q of [
      "cursor=';drop",
      'since=yesterday',
      'since=2026-12-10&until=2026-12-01',
      "sku=' or 1=1",
    ]) {
      await request(app.getHttpServer())
        .get(`/api/orders/export-api-key?${q}`)
        .set('x-api-key', 'test-key')
        .expect(400);
    }
    expect(exportForApiKey).not.toHaveBeenCalled();
  });
});
