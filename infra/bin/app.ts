#!/usr/bin/env node
import * as cdk from 'aws-cdk-lib';
import { MeetingSttStack } from '../lib/meeting-stt-stack';

const app = new cdk.App();

new MeetingSttStack(app, 'MeetingSttStack', {
  env: {
    account: process.env.CDK_DEFAULT_ACCOUNT,
    // CloudFront, Cognito, Transcribe, and Bedrock all live together here.
    region: process.env.CDK_DEFAULT_REGION ?? 'us-east-1',
  },
  description: 'Meeting recording -> STT -> LLM meeting notes, mapped onto Google Calendar',
});
