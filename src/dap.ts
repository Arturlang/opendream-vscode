// The parts of the Debug Adapter Protocol the extension reads or writes itself. Other messages pass through as they are.

export interface DapRequest {
    seq: number;
    type: 'request';
    command: string;
    arguments?: any;
}

export interface DapResponse {
    seq: number;
    type: 'response';
    request_seq: number;
    command: string;
    success: boolean;
    message?: string;
    body?: any;
}

export interface DapEvent {
    seq: number;
    type: 'event';
    event: string;
    body?: any;
}

export type DapMessage = DapRequest | DapResponse | DapEvent;

export type OutputCategory = 'console' | 'important';

/** Answer to a request the extension sent itself */
export interface Reply {
    success: boolean;
    message?: string;
    body?: any;
}
