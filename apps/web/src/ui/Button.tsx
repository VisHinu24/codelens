import type { ButtonHTMLAttributes } from 'react';

type Variant = 'primary' | 'lime' | 'secondary' | 'danger';

const VARIANTS: Record<Variant, string> = {
  primary: 'bg-invert text-on-invert hover:opacity-90',
  lime: 'bg-lime text-on-lime hover:opacity-90',
  secondary: 'bg-surface text-fg ring-1 ring-inset ring-line hover:bg-raised',
  danger:
    'bg-surface text-danger ring-1 ring-inset ring-danger/50 hover:bg-danger hover:text-white',
};

export const buttonClass = (variant: Variant = 'secondary', extra = '') =>
  `inline-flex h-9 items-center justify-center gap-2 rounded-lg px-4 font-medium whitespace-nowrap transition-[background-color,opacity,transform] duration-150 ease-out active:scale-[0.98] disabled:pointer-events-none disabled:opacity-40 ${VARIANTS[variant]} ${extra}`;

export function Button({
  variant,
  className = '',
  type = 'button',
  ...props
}: ButtonHTMLAttributes<HTMLButtonElement> & { variant?: Variant }) {
  return <button type={type} className={buttonClass(variant, className)} {...props} />;
}
