import {SQSClient,ReceiveMessageCommand,DeleteMessageCommand,ChangeMessageVisibilityCommand,GetQueueAttributesCommand} from '@aws-sdk/client-sqs';
import type {FeedbackConfig} from './store';
import type {FeedbackQueue} from './feedback-batch';
export class AwsFeedbackQueue implements FeedbackQueue{
 readonly arn:string;readonly url:string;private readonly client:Pick<SQSClient,'send'|'destroy'>;
 constructor(config:FeedbackConfig,client?:Pick<SQSClient,'send'|'destroy'>){
  if(config.region!=='eu-central-1'||!/^\d{12}$/.test(config.accountId))throw Error('Feedback AWS configuration unavailable');
  this.arn=`arn:aws:sqs:${config.region}:${config.accountId}:cargopilot-security-feedback`;
  this.url=`https://sqs.${config.region}.amazonaws.com/${config.accountId}/cargopilot-security-feedback`;
  this.client=client??new SQSClient({region:config.region,endpoint:`https://sqs.${config.region}.amazonaws.com`,maxAttempts:1,
   requestHandler:{connectionTimeout:2000,requestTimeout:25000}});
 }
 async receive(options:{maxMessages:5;waitSeconds:20;visibilitySeconds:60},signal?:AbortSignal){
  const response=await this.client.send(new ReceiveMessageCommand({QueueUrl:this.url,MaxNumberOfMessages:options.maxMessages,
   WaitTimeSeconds:options.waitSeconds,VisibilityTimeout:options.visibilitySeconds}),{abortSignal:signal});
  return (response.Messages??[]).map(m=>{if(!m.Body||!m.ReceiptHandle)throw Error('Feedback message unavailable');return{body:m.Body,receipt:m.ReceiptHandle,id:m.MessageId};});
 }
 async acknowledge(receipt:string){await this.client.send(new DeleteMessageCommand({QueueUrl:this.url,ReceiptHandle:receipt}),{abortSignal:AbortSignal.timeout(5000)});}
 async changeVisibility(receipt:string,seconds:number){if(seconds!==60)throw Error('Visibility extension bound');await this.client.send(new ChangeMessageVisibilityCommand({QueueUrl:this.url,ReceiptHandle:receipt,VisibilityTimeout:seconds}),{abortSignal:AbortSignal.timeout(5000)});}
 async attributes(){const r=await this.client.send(new GetQueueAttributesCommand({QueueUrl:this.url,AttributeNames:['QueueArn','ApproximateNumberOfMessages','ApproximateNumberOfMessagesNotVisible']}),{abortSignal:AbortSignal.timeout(5000)});if(r.Attributes?.QueueArn!==this.arn)throw Error('Queue identity changed');return{available:Number(r.Attributes.ApproximateNumberOfMessages??0),inFlight:Number(r.Attributes.ApproximateNumberOfMessagesNotVisible??0)};}
 close(){this.client.destroy();}
}
