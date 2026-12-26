import type { VariantProps } from 'class-variance-authority';
import { Link, type LinkProps } from 'react-router-dom';
import { buttonVariants } from '@/components/ui/button';
import { cn } from '@/lib/utils';

// A link that looks like a button: going to a page is a link (it can be opened in a new tab),
// doing something is a <Button>. `cn` matters, as in Button: it drops the base's
// "border-transparent" when the variant has its own border; without it "outline" shows none.
export function ButtonLink({
  variant,
  size,
  ...props
}: Omit<LinkProps, 'className'> & VariantProps<typeof buttonVariants>) {
  return <Link className={cn(buttonVariants({ variant, size }))} {...props} />;
}
