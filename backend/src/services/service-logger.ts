export type ServiceLogger = {
  error(context: Record<string, unknown>, message: string): void;
};
