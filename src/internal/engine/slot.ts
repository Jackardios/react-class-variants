import type {
  AnyRecipe,
  AnySlotRecipe,
  AnySlotRecipeConfig,
  ClassNameValue,
  ResolveOptions,
  SlotRecipe,
  SlotResolveResult,
} from '../core-types';
import {
  appendClassName,
  flattenClassName,
  flattenUserClassName,
  validateClassNameValue,
} from '../class-name';
import {
  buildSelectionKey,
  resolveResultCacheMaxSize,
  SLOT_RESULT_CACHE_MAX_SIZE,
  storeResult,
} from './cache';
import { compileCompounds, matchesCompound } from './compounds';
import {
  createResolvedProps,
  createSkipKeys,
  getNeverCopiedKeys,
  normalizeResolveOptions,
  type NormalizedResolveOptions,
  type SkipKeys,
} from './props';
import {
  attachCompiled,
  compileVariants,
  createNullProtoRecord,
  ensureVariantIndex,
  hasOwnKey,
  isAllowedVariantValue,
  isPlainObject,
  materializeSelection,
  normalizeSelectionValue,
  readVariantClassName,
  type CompiledSelectionValue,
  type RuntimeSystemOptions,
  type SlotClassTable,
  type SlotCompiledRecipe,
  type SlotSelectionState,
} from './shared';

const emptySlotClassTable: SlotClassTable = [];
// Slots objects inherit nothing by name, like a null-prototype record, but keep
// V8 fast properties.
const slotsPrototype: object = /* @__PURE__ */ Object.freeze(
  Object.create(null)
);

function normalizeSlotLeaf(
  value: ClassNameValue | undefined,
  validate: boolean,
  context: string
) {
  // An undefined slot value means no class, as for every optional input.
  if (value === undefined) return undefined;
  if (validate) {
    validateClassNameValue(context, value);
  }
  const className = flattenClassName(value);
  return className || undefined;
}

function compileSlotClassTable(
  value: unknown,
  slotNames: readonly string[],
  slotIndex: Readonly<Record<string, number>>,
  validate: boolean,
  context: string,
  invalidAsEmpty = false
): SlotClassTable {
  if (!isPlainObject(value)) {
    if (!validate && invalidAsEmpty) {
      return emptySlotClassTable;
    }

    throw new Error(
      validate
        ? `react-class-variants: ${context} must be an explicit slot className map.`
        : 'react-class-variants: slotted variant values must be explicit slot className maps.'
    );
  }

  const classNames = slotNames.map<string | undefined>(() => undefined);
  let hasClassName = false;

  for (const slot in value) {
    if (!hasOwnKey(value, slot)) continue;
    const index = slotIndex[slot];

    if (index === undefined) {
      if (validate) {
        throw new Error(
          `react-class-variants: invalid ${context}; slot "${slot}" is not declared in recipe.slots.`
        );
      }
      continue;
    }

    const className = normalizeSlotLeaf(
      value[slot] as ClassNameValue | undefined,
      validate,
      validate ? `${context}.${slot}` : ''
    );
    if (className) {
      hasClassName = true;
    }
    classNames[index] = className;
  }

  return hasClassName ? classNames : emptySlotClassTable;
}

function readSlotClassName(
  classTable: SlotClassTable | undefined,
  index: number
) {
  if (!classTable || classTable.length === 0) {
    return undefined;
  }
  return classTable[index];
}

function resolveTopLevelSlotClassNames(
  compiled: SlotCompiledRecipe,
  input: Record<string, unknown> | undefined
) {
  const value = input?.slotClassNames;
  if (value === undefined) {
    return emptySlotClassTable;
  }

  return compileSlotClassTable(
    value,
    compiled.slotNames,
    compiled.slotIndex,
    compiled.validate,
    'input.slotClassNames',
    !compiled.validate
  );
}

function compileSlotBase(config: AnySlotRecipeConfig, validate: boolean) {
  if (hasOwnKey(config, 'base')) {
    throw new Error(
      'react-class-variants: recipe config cannot define both "base" and "slots".'
    );
  }

  if (!isPlainObject(config.slots)) {
    throw new Error(
      'react-class-variants: slotted recipes require a slots object.'
    );
  }

  const slotNames: string[] = [];
  // Null-prototype so prototype-named slot keys cannot resolve to inherited
  // Object.prototype members (see createNullProtoRecord in engine/shared.ts).
  const slotIndex = createNullProtoRecord<number>();
  const base = [] as Array<string | undefined>;
  const rawSlots = config.slots as Record<string, unknown>;

  for (const slot in rawSlots) {
    if (!hasOwnKey(rawSlots, slot)) continue;
    slotIndex[slot] = slotNames.length;
    slotNames.push(slot);
  }

  for (let index = 0; index < slotNames.length; index += 1) {
    const slotName = slotNames[index];
    base[index] = normalizeSlotLeaf(
      rawSlots[slotName] as ClassNameValue | undefined,
      validate,
      validate ? `slots.${slotName}` : ''
    );
  }

  // slice() drops spare capacity (see compileVariants).
  return {
    base: base.some(Boolean) ? base.slice() : emptySlotClassTable,
    slotIndex,
    slotNames: slotNames.slice(),
  };
}

export function compileSlotRecipe(
  config: AnySlotRecipeConfig,
  options: RuntimeSystemOptions
): SlotCompiledRecipe {
  const { validate } = options;
  const compiledBase = compileSlotBase(config, validate);
  const variantTable = compileVariants({
    compileClassName: (context, value) =>
      compileSlotClassTable(
        value,
        compiledBase.slotNames,
        compiledBase.slotIndex,
        validate,
        context
      ),
    defaultVariants: config.defaultVariants,
    mode: 'slot',
    validate,
    variants: config.variants,
  });
  const compounds = compileCompounds({
    compileClassName: (context, value) =>
      compileSlotClassTable(
        value,
        compiledBase.slotNames,
        compiledBase.slotIndex,
        validate,
        context,
        !validate
      ),
    compounds: config.compoundVariants,
    validate,
    variantTable,
  });

  return {
    base: compiledBase.base,
    compounds,
    merge: options.merge,
    mode: 'slot',
    resultCacheMaxSize: resolveResultCacheMaxSize(
      validate,
      options.merge,
      options.cache,
      SLOT_RESULT_CACHE_MAX_SIZE
    ),
    runtime: options.runtime,
    slotIndex: compiledBase.slotIndex,
    slotNames: compiledBase.slotNames,
    validate,
    variantTable,
  };
}

// Applies per-slot variant overrides on top of the recipe-level selection.
function overrideSelection(
  compiled: SlotCompiledRecipe,
  parentSelection: readonly CompiledSelectionValue[],
  input: Record<string, unknown>
) {
  const { validateOverride } = compiled.runtime;
  if (validateOverride) validateOverride(compiled, input);

  let nextSelection: CompiledSelectionValue[] | undefined;
  const variantIndex = ensureVariantIndex(compiled);

  for (const key in input) {
    if (!hasOwnKey(input, key) || key === 'className') continue;

    const index = variantIndex[key];
    if (index === undefined) continue;

    const value = input[key];
    if (value === undefined) continue;

    nextSelection ??= parentSelection.slice();
    nextSelection[index] = normalizeSelectionValue(
      compiled.variantTable[index].isBoolean,
      value
    );
  }

  return nextSelection ?? parentSelection;
}

export function validateSlotOverride(
  compiled: SlotCompiledRecipe,
  input: Record<string, unknown>
) {
  const variantIndex = ensureVariantIndex(compiled);

  for (const key in input) {
    if (!hasOwnKey(input, key) || key === 'className') continue;

    const index = variantIndex[key];
    if (index === undefined) {
      throw new Error(
        `react-class-variants: unknown slot override prop "${key}".`
      );
    }

    const value = input[key];
    const variant = compiled.variantTable[index];
    if (value !== undefined && !isAllowedVariantValue(variant, value)) {
      throw new Error(
        `react-class-variants: invalid slot override value "${String(
          value
        )}" for variant "${variant.key}".`
      );
    }
  }
}

// The class tables one selection applies, in output order. Collected once per
// selection, so every slot only joins classes instead of matching again.
function collectSlotTables(
  compiled: SlotCompiledRecipe,
  selection: readonly CompiledSelectionValue[]
): SlotClassTable[] {
  const tables: SlotClassTable[] = [];
  const { compounds, variantTable } = compiled;
  if (compiled.base.length !== 0) tables.push(compiled.base);

  for (let index = 0; index < variantTable.length; index += 1) {
    const table = readVariantClassName(variantTable[index], selection[index]);
    if (table !== undefined && table.length !== 0) tables.push(table);
  }

  for (let index = 0; index < compounds.classNames.length; index += 1) {
    if (matchesCompound(selection, compounds, index)) {
      const table = compounds.classNames[index];
      if (table.length !== 0) tables.push(table);
    }
  }

  // Slots objects and cache entries retain it (see compileVariants).
  return tables.slice();
}

// Looks up or builds the state of one selection. Cached under the same
// conditions as root results: a pure `merge` is set and validation is off.
export function getSlotSelectionState(
  compiled: SlotCompiledRecipe,
  selection: readonly CompiledSelectionValue[]
): SlotSelectionState {
  if (!compiled.resultCacheMaxSize) {
    return {
      merged: undefined,
      tables: collectSlotTables(compiled, selection),
    };
  }

  const key = buildSelectionKey(selection);
  return (
    compiled.resultCache?.get(key) ??
    storeResult(compiled, key, {
      // Each index must start as an own property. A hole could read an
      // inherited numeric key as a cache hit.
      merged: compiled.slotNames.map(() => undefined),
      tables: collectSlotTables(compiled, selection),
    })
  );
}

export function resolveSlotClassName(
  compiled: SlotCompiledRecipe,
  slotIndex: number,
  state: SlotSelectionState,
  slotClassNames: SlotClassTable,
  className?: ClassNameValue
) {
  const slotClassName = readSlotClassName(slotClassNames, slotIndex);
  const userClassName = flattenUserClassName(
    'slot input.className',
    className,
    compiled.validate
  );
  // Only class names without per-call additions are shared.
  const merged = slotClassName || userClassName ? undefined : state.merged;
  const cached = merged?.[slotIndex];
  if (cached !== undefined) return cached;

  const { tables } = state;
  let output = '';

  for (let index = 0; index < tables.length; index += 1) {
    output = appendClassName(output, tables[index][slotIndex]);
  }

  output = appendClassName(output, slotClassName);
  output = appendClassName(output, userClassName);

  if (compiled.merge) output = compiled.merge(output);
  if (merged) merged[slotIndex] = output;
  return output;
}

// `styled()` view path: className and slotClassNames stay out of the host
// props (the skip record drops them).
export function resolveSlotViewState(
  compiled: SlotCompiledRecipe,
  input: Record<string, unknown>,
  options: NormalizedResolveOptions | undefined,
  skip: SkipKeys
) {
  const selection = compiled.runtime.select(compiled, input, true);

  return {
    props: createResolvedProps(compiled, input, options, selection, skip),
    selection,
    slotClassNames: resolveTopLevelSlotClassNames(compiled, input),
    state: getSlotSelectionState(compiled, selection),
    variants: materializeSelection(compiled, selection),
  };
}

export function createSlotRenderers(
  compiled: SlotCompiledRecipe,
  selection: readonly CompiledSelectionValue[],
  slotClassNames: SlotClassTable,
  state: SlotSelectionState
) {
  const slots: Record<string, (input?: Record<string, unknown>) => string> =
    Object.create(slotsPrototype);

  function createRenderer(slotIndex: number) {
    return (input?: Record<string, unknown>) => {
      if (!input) {
        // With no overrides a hit can skip all per-call class handling.
        if (!slotClassNames.length) {
          const cached = state.merged?.[slotIndex];
          if (cached !== undefined) return cached;
        }
        return resolveSlotClassName(compiled, slotIndex, state, slotClassNames);
      }

      const nextSelection = overrideSelection(compiled, selection, input);
      return resolveSlotClassName(
        compiled,
        slotIndex,
        nextSelection === selection
          ? state
          : getSlotSelectionState(compiled, nextSelection),
        slotClassNames,
        input.className as ClassNameValue | undefined
      );
    };
  }

  for (let index = 0; index < compiled.slotNames.length; index += 1) {
    slots[compiled.slotNames[index]] = createRenderer(index);
  }

  return slots;
}

export function createSlotRecipe(compiled: SlotCompiledRecipe): AnyRecipe {
  let skipKeys: SkipKeys | undefined;
  const slotRecipe = ((input?: Record<string, unknown>) => {
    const selection = compiled.runtime.select(compiled, input, false);

    return createSlotRenderers(
      compiled,
      selection,
      resolveTopLevelSlotClassNames(compiled, input),
      getSlotSelectionState(compiled, selection)
    );
  }) as SlotRecipe & {
    resolve: SlotRecipe['resolve'];
  };

  slotRecipe.resolve = <
    TInput extends Record<string, unknown> | undefined = undefined,
    const TOptions extends ResolveOptions | undefined = undefined,
  >(
    input?: TInput,
    options?: TOptions
  ): SlotResolveResult<AnySlotRecipe, TInput, TOptions> => {
    const normalizedOptions = normalizeResolveOptions(compiled, options);
    const selection = compiled.runtime.select(compiled, input, true);

    return {
      resolvedProps: createResolvedProps(
        compiled,
        input,
        normalizedOptions,
        selection,
        (skipKeys ??= createSkipKeys(getNeverCopiedKeys(compiled)))
      ) as SlotResolveResult<AnySlotRecipe, TInput, TOptions>['resolvedProps'],
      slots: createSlotRenderers(
        compiled,
        selection,
        resolveTopLevelSlotClassNames(compiled, input),
        getSlotSelectionState(compiled, selection)
      ),
      variants: materializeSelection(compiled, selection) as SlotResolveResult<
        AnySlotRecipe,
        TInput,
        TOptions
      >['variants'],
    };
  };

  return attachCompiled(slotRecipe as AnyRecipe, compiled);
}
