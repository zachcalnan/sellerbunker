import { INestApplication } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { AmazonUnfulfillableApiKeyController } from './amazon-unfulfillable-api-key.controller';
import { AmazonService } from './amazon.service';

describe('GET /api/amazon/unfulfillable-detail-api-key', () => {
  let app: INestApplication;
  const getUnfulfillableDetailForOrg = jest.fn(async () => ({
    readOnly: true,
    sku: 'WG-FSVU-P85J',
    inventory: { unfulfillableQuantity: { totalUnfulfillableQuantity: 2 } },
  }));
  const OLD_ENV = process.env;

  beforeAll(async () => {
    process.env = {
      ...OLD_ENV,
      SELLERBUNKER_API_KEY: 'test-key',
      SELLERBUNKER_API_ORG_ID: 'org-own',
    };
    const mod = await Test.createTestingModule({
      imports: [ConfigModule.forRoot({ isGlobal: true, ignoreEnvFile: true })],
      controllers: [AmazonUnfulfillableApiKeyController],
      providers: [{ provide: AmazonService, useValue: { getUnfulfillableDetailForOrg } }],
    }).compile();
    app = mod.createNestApplication();
    app.setGlobalPrefix('api');
    await app.init();
  });

  afterAll(async () => {
    await app.close();
    process.env = OLD_ENV;
  });

  beforeEach(() => getUnfulfillableDetailForOrg.mockClear());

  it('rejects requests without the API key', async () => {
    await request(app.getHttpServer())
      .get('/api/amazon/unfulfillable-detail-api-key?sku=WG-FSVU-P85J')
      .expect(401);
    await request(app.getHttpServer())
      .get('/api/amazon/unfulfillable-detail-api-key?sku=WG-FSVU-P85J')
      .set('x-api-key', 'wrong')
      .expect(401);
    expect(getUnfulfillableDetailForOrg).not.toHaveBeenCalled();
  });

  it('uses the configured org and ignores caller orgId', async () => {
    const res = await request(app.getHttpServer())
      .get('/api/amazon/unfulfillable-detail-api-key?sku=WG-FSVU-P85J&orgId=someone-else')
      .set('x-api-key', 'test-key')
      .expect(200);
    expect(res.body.readOnly).toBe(true);
    expect(getUnfulfillableDetailForOrg).toHaveBeenCalledWith('org-own', 'WG-FSVU-P85J');
  });
});
