**Buttons meant to be enabled no longer come out disabled.** The page helper wrote an attribute given as
`null` as the text "null", so a button marked `disabled: … ? "" : null` was always disabled, the Close
focus panel's Apply button among them. A `null` attribute is now left out.
