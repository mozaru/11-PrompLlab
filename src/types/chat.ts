import type { RegexFlag } from "./placeholders";

export type Role = 'user' | 'assistant' | 'system';

export type ChatMessage = {
  id: string;
  role: Role;
  content: string;
  createdAt: number; // Date.now()
  error?: boolean;
  include?: boolean; 
};

export type MethodType = 'GET' | 'POST' | 'PUT' | 'DELETE' | 'PATCH' | 'OPTIONS' | 'HEAD';
export type AgentMcpServerTool = { endpoint:string, session_id:string|null|undefined, protocol:'restapi' | 'json-rpc2', type:'http' | 'websocket' | 'stdio', url?:string, command?:string, args?:string[] };
export type AgentTool = {
  id?: string;
  type: 'regex' | 'prompt' | 'const' | 'restapi' | 'function' | 'mcp-tool' ;
  name: string;
  description: string;
  parameters: Record<string, any>;
} & (
  | {
      type: 'regex';
      regexTemplate: string;
      baseText: string;
      flags?: RegexFlag[]; // ex: ['i', 'm']
      template: string;
      defaultValue?: string;
    }
  | {
      type: 'prompt';
      promptTemplate: string;
      systemPrompt?: string;
    }
  | {
      type: 'const';
      value: string;
    }
  | {
      type:'restapi';
      endpoint:string;
      method: MethodType; 
      headers : Record<string,string>;
      strJsonBody : string;
    }
  | {
      type: 'function';
      functionName: string;
      functionCode: string;
    }
  | {
      type:'mcp-tool';
      method:string;
      mcpserver: AgentMcpServerTool
    }
);
     


export type SendStatus = 'idle' | 'sending' | 'error';