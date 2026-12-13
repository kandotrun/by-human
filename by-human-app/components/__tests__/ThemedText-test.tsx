import { expect, it } from '@jest/globals';
import * as React from 'react';
import renderer from 'react-test-renderer';

import { ThemedText } from '../ThemedText';

it(`renders correctly`, async () => {
  let view!: renderer.ReactTestRenderer;
  await renderer.act(async () => {
    view = renderer.create(<ThemedText>Snapshot test!</ThemedText>);
  });
  expect(view.toJSON()).toMatchSnapshot();
  await renderer.act(async () => { view.unmount(); });
});
