import type { ComponentPropsWithoutRef, ReactNode } from 'react'

type Props = ComponentPropsWithoutRef<'section'> & {
  heading?: ReactNode
  description?: ReactNode
}

/** A settings category with its heading above the shared card. */
export function DesktopSettingsGroup({ heading, description, children, ...section }: Props) {
  return <section {...section} className="dshDesktopSettingsGroup">
    {heading && <div>
      <h3 id={section['aria-labelledby']}>{heading}</h3>
      {description && <p className="dshDesktopSettingsGroupIntro">{description}</p>}
    </div>}
    <div className="dshDesktopSettingsCard">{children}</div>
  </section>
}
