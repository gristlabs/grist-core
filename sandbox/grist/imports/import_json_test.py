from unittest import TestCase
from imports import import_json

class TestImportJSON(TestCase):

  maxDiff = None

  def test_simple_json_array(self):
    grist_tables = import_json.dumps([{'a': 1, 'b': 'baba'}, {'a': 4, 'b': 'abab'}], '')
    self.assertEqual(grist_tables['tables'], [{
      'column_metadata': [
        {'id': 'a', 'type': 'Numeric'}, {'id': 'b', 'type': 'Text'}],
      'table_data': [[1, 4],  ['baba', 'abab']],
      'table_name': ''
    }])

  def test_missing_data(self):
    grist_tables = import_json.dumps([{'a': 1}, {'b': 'abab'}, {'a': 4}])
    self.assertEqual(grist_tables['tables'], [{
      'column_metadata': [
        {'id': 'a', 'type': 'Numeric'}, {'id': 'b', 'type': 'Text'}],
      'table_data': [[1, None, 4],  [None, 'abab', None]],
      'table_name': ''
    }])

  def test_even_more_simple_array(self):
    self.assertEqual(
      import_json.dumps(['apple', 'pear', 'banana'], '')['tables'],
      [{
        'column_metadata': [
          {'id': '', 'type': 'Text'}],
        'table_data': [['apple', 'pear', 'banana']],
        'table_name': ''
        }])

  def test_mixing_simple_and_even_more_simple(self):
    self.assertEqual(
      import_json.dumps(['apple', 'pear', {'a': 'some cucumbers'}, 'banana'], '')['tables'],
      [{
        'column_metadata': [
          {'id': '', 'type': 'Text'},
          {'id': 'a', 'type': 'Text'}],
        'table_data': [['apple', 'pear', None, 'banana'], [None, None, 'some cucumbers', None]],
        'table_name': ''
        }])

  def test_array_with_reference(self):
    # todo: reference should follow Grist's format
    self.assertEqual(
      import_json.dumps([{'a': {'b': 2}, 'c': 'foo'}], 'Hello')['tables'],
      [{
          'column_metadata': [
            {'id': 'a', 'type': 'Ref:Hello_a'}, {'id': 'c', 'type': 'Text'}
          ],
          'table_data': [[1],  ['foo']],
          'table_name': 'Hello'
        }, {
          'column_metadata': [
            {'id': 'b', 'type': 'Numeric'}
          ],
          'table_data': [[2]],
          'table_name': 'Hello_a'
        }])

  def test_nested_nested_object(self):
    self.assertEqual(
      import_json.dumps([{'a': {'b': 2, 'd': {'a': 'sugar'}}, 'c': 'foo'}], 'Hello')['tables'],
      [{
          'column_metadata': [
            {'id': 'a', 'type': 'Ref:Hello_a'}, {'id': 'c', 'type': 'Text'}
          ],
          'table_data': [[1],  ['foo']],
          'table_name': 'Hello'
        }, {
          'column_metadata': [
            {'id': 'b', 'type': 'Numeric'}, {'id': 'd', 'type': 'Ref:Hello_a_d'}
          ],
          'table_data': [[2], [1]],
          'table_name': 'Hello_a'
        }, {
          'column_metadata': [
            {'id': 'a', 'type': 'Text'}
          ],
          'table_data': [['sugar']],
          'table_name': 'Hello_a_d'
        }])


  def test_array_with_list(self):
    self.assertEqual(
      import_json.dumps([{'a': ['ES', 'FR', 'US']}, {'a': ['FR']}], 'Hello')['tables'],
      [{
        'column_metadata': [],
        'table_data': [],
        'table_name': 'Hello'
        }, {
          'column_metadata': [{'id': '', 'type': 'Text'}, {'id': 'Hello', 'type': 'Ref:Hello'}],
          'table_data': [['ES', 'FR', 'US', 'FR'], [1, 1, 1, 2]],
          'table_name': 'Hello_a'
        }])

  def test_array_with_list_of_dict(self):
    self.assertEqual(
      import_json.dumps([{'a': [{'b': 1}, {'b': 4}]}, {'c': 2}], 'Hello')['tables'],
      [ {
          'column_metadata': [{'id': 'c', 'type': 'Numeric'}],
          'table_data': [[None, 2]],
          'table_name': 'Hello'
        }, {
          'column_metadata': [
            {'id': 'b', 'type': 'Numeric'},
            {'id': 'Hello', 'type': 'Ref:Hello'}
          ],
          'table_data': [[1, 4], [1, 1]],
          'table_name': 'Hello_a'
        }])


  def test_array_of_array(self):
    self.assertEqual(
      import_json.dumps([['FR', 'US'], ['ES', 'CH']], 'Hello')['tables'],
      [{
          'column_metadata': [],
          'table_data': [],
          'table_name': 'Hello'
        }, {
          'column_metadata': [{'id': '', 'type': 'Text'}, {'id': 'Hello', 'type': 'Ref:Hello'}],
          'table_data': [['FR', 'US', 'ES', 'CH'], [1, 1, 2, 2]],
          'table_name': 'Hello_'
        }, ])


  def test_json_dict(self):
    self.assertEqual(
      import_json.dumps({
        'foo': [{'a': 1, 'b': 'santa'}, {'a': 4, 'b': 'cats'}],
        'bar': [{'c': 2, 'd': 'ducks'}, {'c': 5, 'd': 'dogs'}],
        'status': {'success': True, 'time': '5s'}
      }, 'Hello')['tables'], [{
          'table_name': 'Hello',
          'column_metadata': [{'id': 'status', 'type': 'Ref:Hello_status'}],
          'table_data': [[1]]
        }, {
          'table_name': 'Hello_bar',
          'column_metadata': [
            {'id': 'c', 'type': 'Numeric'},
            {'id': 'd', 'type': 'Text'},
            {'id': 'Hello', 'type': 'Ref:Hello'}
          ],
          'table_data': [[2, 5], ['ducks', 'dogs'], [1, 1]]
        }, {
          'table_name': 'Hello_foo',
          'column_metadata': [
            {'id': 'a', 'type': 'Numeric'},
            {'id': 'b', 'type': 'Text'},
            {'id': 'Hello', 'type': 'Ref:Hello'}],
          'table_data': [[1, 4], ['santa', 'cats'], [1, 1]]
        }, {
          'table_name': 'Hello_status',
          'column_metadata': [
            {'id': 'success', 'type': 'Bool'},
            {'id': 'time', 'type': 'Text'}
          ],
          'table_data': [[True], ['5s']]
        }])

  def test_json_types(self):
    self.assertEqual(import_json.dumps({
      'a': 3, 'b': 3.14, 'c': True, 'd': 'name', 'e': -4, 'f': '3.14', 'g': None
    }, 'Hello')['tables'],
      [{
        'table_name': 'Hello',
        'column_metadata': [
          {'id': 'a', 'type': 'Numeric'},
          {'id': 'b', 'type': 'Numeric'},
          {'id': 'c', 'type': 'Bool'},
          {'id': 'd', 'type': 'Text'},
          {'id': 'e', 'type': 'Numeric'},
          {'id': 'f', 'type': 'Text'},
          {'id': 'g', 'type': 'Text'}
        ],
      'table_data': [[3], [3.14], [True], ['name'], [-4], ['3.14'], [None]]
      }])

  def test_type_is_defined_with_first_value(self):
    tables = import_json.dumps([{'a': 'some text'}, {'a': 3}], '')
    self.assertIsNotNone(tables['tables'])
    self.assertIsNotNone(tables['tables'][0])
    self.assertIsNotNone(tables['tables'][0]['column_metadata'])
    self.assertIsNotNone(tables['tables'][0]['column_metadata'][0])
    self.assertEqual(tables['tables'][0]['column_metadata'][0]['type'], 'Text')

  def test_distinct_paths_with_the_same_flattened_name(self):
    data = [
      {'id': 'first', 'order': {'id': 'A', 'lines': [{'sku': 'nested'}]}},
      {'id': 'second', 'order_lines': [{'sku': 'direct'}]},
      {'id': 'third', 'order': {'id': 'B', 'lines': [{'sku': 'nested again'}]},
       'order_lines': [{'sku': 'direct again'}]},
    ]
    tables = import_json.dumps(data, 'Sales')['tables']
    self.assertEqual(tables, import_json.dumps(data, 'Sales')['tables'])
    by_name = {t['table_name']: t for t in tables}
    self.assertEqual(len(by_name), 4)
    for name, parent, skus, ids, labels in [
        ('Sales_order_lines', 'Sales_order', ['nested', 'nested again'], [1, 2], ['A', 'B']),
        ('Sales_order_lines2', 'Sales', ['direct', 'direct again'], [2, 3], ['second', 'third']),
    ]:
      self.assertEqual(by_name[name]['column_metadata'][-1], {'id': parent, 'type': 'Ref:' + parent})
      self.assertEqual(by_name[name]['table_data'], [skus, ids])
      parent_labels = by_name[parent]['table_data'][0]
      self.assertEqual([parent_labels[i-1] for i in by_name[name]['table_data'][-1]], labels)

  def test_colliding_object_references(self):
    data = {'a': {'b': {'value': 1}}, 'a_b': {'value': 2}}
    root, nested, first, second = import_json.dumps(data, 'Sales')['tables']
    self.assertEqual(nested['column_metadata'][0]['type'], 'Ref:' + first['table_name'])
    self.assertEqual(root['column_metadata'][1]['type'], 'Ref:' + second['table_name'])
    self.assertEqual(first['table_data'], [[1]])
    self.assertEqual(second['table_data'], [[2]])

  def test_select_colliding_tables(self):
    data = {'a': {'b': [1]}, 'a_b': [2]}
    for name, value in [('Sales_a_b', 1), ('Sales_a_b2', 2)]:
      result = import_json.dumps(data, 'Sales', {'includes': name, 'excludes': ''})
      self.assertEqual([t['table_name'] for t in result['tables']], [name])
      self.assertEqual(result['tables'][0]['table_data'], [[value]])
    result = import_json.dumps(data, 'Sales', {'includes': '', 'excludes': 'Sales_a_b'})
    self.assertEqual([t['table_name'] for t in result['tables']], ['Sales', 'Sales_a', 'Sales_a_b2'])

  def test_prefix_filter_without_collisions(self):
    data = {'items': [1], 'items2': [2]}
    result = import_json.dumps(data, 'Sales', {'includes': 'Sales_item', 'excludes': ''})
    self.assertEqual([t['table_name'] for t in result['tables']], ['Sales_items', 'Sales_items2'])

  def test_first_unique_key(self):
    self.assertEqual(import_json.first_available_key({'a': 1}, 'a'), 'a2')
    self.assertEqual(import_json.first_available_key({'a': 1}, 'b'), 'b')
    self.assertEqual(import_json.first_available_key({'a': 1, 'a2': 1}, 'a'), 'a3')


def dump_tables(options):
  data = {
    "foos": [
      {'foo': 1, 'link': [1, 2]},
      {'foo': 2, 'link': [1, 2]}
    ],
    "bar": {'hi': 'santa'}
  }
  return [t for t in import_json.dumps(data, 'FooBar', options)['tables']]


class TestParseOptions(TestCase):

  maxDiff = None

  # helpers
  def assertColInTable(self, tables, **kwargs):
    table = next(t for t in tables if t['table_name'] == kwargs['table_name'])
    self.assertEqual(any(col['id'] == kwargs['col_id'] for col in table['column_metadata']),
                     kwargs['present'])

  def assertTableNamesEqual(self, tables, expected_table_names):
    table_names = [t['table_name'] for t in tables]
    self.assertEqual(sorted(table_names), sorted(expected_table_names))

  def test_including_empty_string_includes_all(self):
    tables = dump_tables({'includes': '', 'excludes': ''})
    self.assertTableNamesEqual(tables, ['FooBar', 'FooBar_bar', 'FooBar_foos', 'FooBar_foos_link'])

  def test_including_foos_includes_nested_object_and_removes_ref_to_table_not_included(self):
    tables = dump_tables({'includes': 'FooBar_foos', 'excludes': ''})
    self.assertTableNamesEqual(tables, ['FooBar_foos', 'FooBar_foos_link'])
    self.assertColInTable(tables, table_name='FooBar_foos', col_id='FooBar', present=False)
    tables = dump_tables({'includes': 'FooBar_foos_link', 'excludes': ''})
    self.assertTableNamesEqual(tables, ['FooBar_foos_link'])
    self.assertColInTable(tables, table_name='FooBar_foos_link', col_id='FooBar_foos',
                          present=False)

  def test_excluding_foos_excludes_nested_object_and_removes_link_to_excluded_table(self):
    tables = dump_tables({'includes': '', 'excludes': 'FooBar_foos'})
    self.assertTableNamesEqual(tables, ['FooBar', 'FooBar_bar'])
    self.assertColInTable(tables, table_name='FooBar', col_id='foos', present=False)

  def test_excludes_works_on_nested_object_that_are_included(self):
    tables = dump_tables({'includes': 'FooBar_foos', 'excludes': 'FooBar_foos_link'})
    self.assertTableNamesEqual(tables, ['FooBar_foos'])

  def test_excludes_works_on_property(self):
    tables = dump_tables({'includes': '', 'excludes': 'FooBar_foos_foo'})
    self.assertTableNamesEqual(tables, ['FooBar', 'FooBar_foos', 'FooBar_foos_link', 'FooBar_bar'])
    self.assertColInTable(tables, table_name='FooBar_foos', col_id='foo', present=False)

  def test_works_with_multiple_includes(self):
    tables = dump_tables({'includes': 'FooBar_foos_link', 'excludes': ''})
    self.assertTableNamesEqual(tables, ['FooBar_foos_link'])
    tables = dump_tables({'includes': 'FooBar_foos_link;FooBar_bar', 'excludes': ''})
    self.assertTableNamesEqual(tables, ['FooBar_bar', 'FooBar_foos_link'])

  def test_works_with_multiple_excludes(self):
    tables = dump_tables({'includes': '', 'excludes': 'FooBar_foos_link;FooBar_bar'})
    self.assertTableNamesEqual(tables, ['FooBar', 'FooBar_foos'])
