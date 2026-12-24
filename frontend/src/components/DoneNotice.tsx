import { Alert, AlertDescription } from '@/components/ui/alert';

// "It's done" after an action whose result isn't obvious from the page: what an archive
// took with it, or that a building was deleted. role="status", as for warnings: announced
// politely. Shows nothing for null.
export function DoneNotice({ message }: { message: string | null }) {
  if (message === null) {
    return null;
  }
  return (
    <Alert role="status">
      <AlertDescription>{message}</AlertDescription>
    </Alert>
  );
}
